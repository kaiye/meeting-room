"""Voiceprint decisions without a model download, microphone or network."""

import asyncio
import io
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock

import numpy as np
import soundfile as sf

from fastapi import HTTPException
from starlette.requests import Request
from funasr_openai_server import (
    Engine, MIN_VOICEPRINT_SCORE, VOICE_DIMENSIONS, VOICE_MODEL,
    _match_voiceprint, _speaker_vectors, create_app,
)


class VoiceprintTests(unittest.TestCase):
    def test_speaker_vectors(self):
        row = [2.0] + [0.0] * (VOICE_DIMENSIONS - 1)
        self.assertEqual(_speaker_vectors(None, 2), [None, None])
        vectors = _speaker_vectors(json.dumps([row, None]), 2)
        self.assertEqual(vectors[0][0], 1.0)
        self.assertIsNone(vectors[1])
        for invalid in ("invalid", "[]", "[[1]]", json.dumps([[0.0] * VOICE_DIMENSIONS]),
                        json.dumps([[float("nan")] * VOICE_DIMENSIONS])):
            with self.assertRaises(HTTPException) as caught:
                _speaker_vectors(invalid, 1)
            self.assertEqual(caught.exception.status_code, 400)

    def test_local_embedding_endpoint(self):
        engine = Mock()
        engine.embed.return_value = np.eye(1, VOICE_DIMENSIONS)[0]
        app = create_app(engine, "", refine=False)
        route = next(r.endpoint for r in app.routes if r.path == "/v1/voiceprints/embedding")

        def request(raw):
            req = Request({"type": "http", "method": "POST", "headers": []})
            req._body = raw
            return asyncio.run(route(req))

        def wav(seconds, rate=16000):
            buf = io.BytesIO()
            sf.write(buf, np.zeros(rate * seconds), rate, subtype="PCM_16", format="WAV")
            return buf.getvalue()

        for raw, status in [(b"bad", 400), (wav(1), 400), (wav(3, 8000), 400), (wav(11), 413)]:
            with self.assertRaises(HTTPException) as caught:
                request(raw)
            self.assertEqual(caught.exception.status_code, status)
        engine.embed.assert_not_called()
        res = request(wav(2))
        self.assertEqual(res["model"], VOICE_MODEL)
        self.assertEqual(res["embedding"], engine.embed.return_value.tolist())
        engine.embed.assert_called_once()

    def test_cutoff_and_near_ties(self):
        self.assertEqual(MIN_VOICEPRINT_SCORE, 0.36)
        cases = [
            ({}, "Sam", None, "no_sample"),
            ({"Sam": 0.36}, "Sam", None, "below_threshold"),
            ({"Sam": 0.359, "Kim": 0.338}, "Sam", None, "below_threshold"),
            ({"Sam": 0.375, "Kim": 0.338}, "Sam", "Sam", "continuity"),
            ({"Sam": 0.375, "Kim": 0.338}, "", None, "ambiguous"),
            ({"Sam": 0.361}, "", "Sam", "matched"),
            ({"Sam": 0.58, "Kim": 0.61}, "", None, "ambiguous"),
            ({"Sam": 0.58, "Kim": 0.61}, "Sam", "Sam", "continuity"),
            ({"Sam": 0.58, "Kim": 0.63}, "Sam", "Sam", "continuity"),
            ({"Sam": 0.36, "Kim": 0.38}, "Sam", None, "ambiguous"),
            ({"Sam": 0.58, "Kim": 0.82}, "Sam", "Kim", "matched"),
            ({"Sam": 0.62, "Kim": 0.61}, "Lee", None, "ambiguous"),
        ]
        for scores, previous, expected, reason in cases:
            with self.subTest(scores=scores, previous=previous):
                self.assertEqual(_match_voiceprint(scores, MIN_VOICEPRINT_SCORE, previous), (expected, reason))

    def test_only_adjacent_opening_cluster_can_inherit_a_name(self):
        engine = Engine.__new__(Engine)
        engine.sv_threshold = MIN_VOICEPRINT_SCORE
        refs = {"Sam": np.array([1, 0]), "Kim": np.array([0, 1])}
        with tempfile.TemporaryDirectory() as folder:
            tmp = Path(folder)
            wav = tmp / "chunk.wav"
            sf.write(wav, np.zeros(16000 * 6), 16000)
            for previous_gap, expected in [(1500, "Sam"), (1501, "A")]:
                segments = [
                    {"cluster": 3, "start": 0.5, "end": 1.5},
                    {"cluster": 8, "start": 1.5, "end": 2.5},
                    {"cluster": 3, "start": 2.5, "end": 3.5},
                    {"cluster": 9, "start": 3.5, "end": 4.5},
                    {"cluster": 11, "start": 4.5, "end": 5.5},
                ]
                engine.embed = Mock(side_effect=[np.array(v) for v in [
                    [0.58, 0.61], [0.58, 0.61], [0.32, 0.36], [0.28, 0.83],
                ]])
                decisions = engine.label_speakers(segments, wav, refs, tmp, "Sam", previous_gap)
                self.assertEqual([s["speaker"] for s in segments], [expected, "B", expected, "C", "Kim"])
                self.assertEqual(decisions[0]["scores"], {"Sam": 0.58, "Kim": 0.61})
                self.assertEqual(decisions[1]["reason"], "ambiguous")
                self.assertEqual(decisions[2]["reason"], "below_threshold")
                self.assertEqual(decisions[3]["reason"], "matched")

    def test_no_references_or_short_audio(self):
        engine = Engine.__new__(Engine)
        engine.sv_threshold = MIN_VOICEPRINT_SCORE
        engine.embed = Mock(side_effect=AssertionError("no clip should be embedded"))
        with tempfile.TemporaryDirectory() as folder:
            tmp = Path(folder)
            wav = tmp / "chunk.wav"
            sf.write(wav, np.zeros(16000), 16000)
            segments = [{"cluster": 1, "start": 0, "end": 0.3}, {"cluster": 2, "start": 0.3, "end": 0.6}]
            for refs, reason in [({}, "no_references"), ({"Sam": np.ones(2)}, "no_sample")]:
                decisions = engine.label_speakers(segments, wav, refs, tmp, "Sam")
                self.assertEqual([s["speaker"] for s in segments], ["A", "B"])
                self.assertEqual([d["reason"] for d in decisions], [reason, reason])


if __name__ == "__main__":
    unittest.main()
