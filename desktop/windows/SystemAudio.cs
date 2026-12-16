using System;
using System.Threading;
using System.Windows.Forms;
using NAudio.CoreAudioApi;
using NAudio.Wave;

namespace MeetingRoom
{
    // WASAPI loopback reads only the default render endpoint. It never requests
    // a screen or video stream. The WebView microphone drives the recording clock.
    sealed class SystemAudio : IDisposable
    {
        readonly Control owner;
        readonly Action<object> send;
        readonly System.Windows.Forms.Timer retry = new System.Windows.Forms.Timer { Interval = 1000 };
        WasapiLoopbackCapture capture;
        MMDevice endpoint;
        int session, queued;
        bool interrupted;

        public SystemAudio(Control owner, Action<object> send)
        {
            this.owner = owner;
            this.send = send;
            retry.Tick += (_, __) => {
                try {
                    using (var devices = new MMDeviceEnumerator())
                    using (var current = devices.GetDefaultAudioEndpoint(DataFlow.Render, Role.Multimedia))
                        if (capture != null && current.ID == endpoint.ID) return;
                    Open();
                } catch { Disconnect(); }
            };
        }

        public void Start(int id)
        {
            Stop();
            session = id;
            try { Open(); retry.Start(); }
            catch { Stop(); throw; }
        }

        void Open()
        {
            Release();
            using (var devices = new MMDeviceEnumerator())
                endpoint = devices.GetDefaultAudioEndpoint(DataFlow.Render, Role.Multimedia);
            var current = capture = new WasapiLoopbackCapture(endpoint);
            var format = current.WaveFormat;
            if (!(format.Encoding == WaveFormatEncoding.IeeeFloat && format.BitsPerSample == 32) &&
                !(format.Encoding == WaveFormatEncoding.Pcm && format.BitsPerSample == 16))
                throw new NotSupportedException("Unsupported WASAPI mix format: " + format);
            current.DataAvailable += (_, e) => {
                if (e.BytesRecorded <= 0 || Volatile.Read(ref queued) >= 8) return;
                var pcm = Mono(e.Buffer, e.BytesRecorded, format);
                Interlocked.Increment(ref queued);
                try {
                    owner.BeginInvoke(new Action(() => {
                        Interlocked.Decrement(ref queued);
                        if (capture == current)
                            send(new {audioSession = session, rate = format.SampleRate, pcm = Convert.ToBase64String(pcm)});
                    }));
                } catch (InvalidOperationException) { Interlocked.Decrement(ref queued); }
            };
            current.RecordingStopped += (_, __) => {
                if (capture == current) Disconnect();
            };
            current.StartRecording();
            if (interrupted) send(new {audioSession = session, lost = false});
            interrupted = false;
        }

        internal static byte[] Mono(byte[] data, int length, WaveFormat format)
        {
            int stride = format.BlockAlign, width = format.BitsPerSample / 8;
            var result = new byte[2 * (length / stride)];
            for (int i = 0, j = 0; i + stride <= length; i += stride) {
                double sum = 0;
                for (int k = 0; k < stride; k += width)
                    sum += width == 4 ? BitConverter.ToSingle(data, i+k) * 32767 : BitConverter.ToInt16(data, i+k);
                int v = (int)Math.Max(-32768, Math.Min(32767, sum / format.Channels));
                result[j++] = (byte)v;
                result[j++] = (byte)(v >> 8);
            }
            return result;
        }

        void Disconnect()
        {
            Release();
            if (!interrupted) send(new {audioSession = session, lost = true});
            interrupted = true;
        }

        void Release()
        {
            var old = capture;
            capture = null;
            old?.Dispose();
            endpoint?.Dispose();
            endpoint = null;
        }

        public void Stop()
        {
            retry.Stop();
            interrupted = false;
            Release();
        }

        public void Dispose() { Stop(); retry.Dispose(); }
    }
}
