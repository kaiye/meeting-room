package store

import (
	"context"
	"regexp"
	"strings"
	"unicode"
)

type meetingWithSummary struct {
	Meeting
	SummaryContent string `db:"summary_content"`
}

// SearchMeetings performs case-insensitive fuzzy search across meeting titles
// and meeting summaries (Markdown stripped).
//
// Matching rules:
//   - Space-separated tokens are ALL required across title + summary.
//   - Each token matches if it appears as a substring (case-insensitive) OR as
//     a compact ordered subsequence within a tight window (fuzzy match for
//     abbreviations / partial phrases / skipped punctuation).
//   - Meetings matched in the summary include a plain-text SummarySnippet
//     centered around the first matched term.
func (s *Store) SearchMeetings(ctx context.Context, rawQuery string) ([]Meeting, error) {
	tokens := tokenizeQuery(rawQuery)
	if len(tokens) == 0 {
		return s.ListMeetings(ctx)
	}

	rows := []meetingWithSummary{}
	err := s.db.SelectContext(ctx, &rows, `
		SELECT m.*, COALESCE(s.content, '') AS summary_content
		FROM meetings m
		LEFT JOIN summaries s ON s.meeting_id = m.id
		ORDER BY m.created_at DESC`)
	if err != nil {
		return nil, err
	}

	out := make([]Meeting, 0, len(rows))
	for i := range rows {
		m := rows[i].Meeting
		m.decodeParticipants()

		titleLower := strings.ToLower(m.Title)
		plainSummary := stripMarkdownForSearch(rows[i].SummaryContent)
		summaryLower := strings.ToLower(plainSummary)

		titleHitAll := true
		summaryHitAny := false
		titleHitAny := false
		firstSummaryOffset := -1
		firstSummaryLen := 0

		matchedAll := true
		for _, tok := range tokens {
			tHit, _, _ := fuzzyMatch(titleLower, tok)
			sHit, sStart, sEnd := fuzzyMatch(summaryLower, tok)
			if !tHit {
				titleHitAll = false
			} else {
				titleHitAny = true
			}
			if sHit {
				summaryHitAny = true
				if firstSummaryOffset < 0 || sStart < firstSummaryOffset {
					firstSummaryOffset = sStart
					firstSummaryLen = sEnd - sStart
				}
			}
			if !tHit && !sHit {
				matchedAll = false
				break
			}
		}
		if !matchedAll {
			continue
		}

		switch {
		case (titleHitAll || titleHitAny) && summaryHitAny:
			m.MatchIn = "both"
		case summaryHitAny:
			m.MatchIn = "summary"
		default:
			m.MatchIn = "title"
		}
		if summaryHitAny && firstSummaryOffset >= 0 {
			m.SummarySnippet = buildSnippet(plainSummary, firstSummaryOffset, firstSummaryLen, 96)
		}
		out = append(out, m)
	}
	return out, nil
}

func tokenizeQuery(raw string) []string {
	fields := strings.Fields(strings.ToLower(strings.TrimSpace(raw)))
	if len(fields) == 0 {
		return nil
	}
	// Deduplicate while preserving order.
	seen := make(map[string]bool, len(fields))
	out := make([]string, 0, len(fields))
	for _, f := range fields {
		if !seen[f] {
			seen[f] = true
			out = append(out, f)
		}
	}
	return out
}

// fuzzyMatch checks exact case-insensitive substring first, then falls back to
// a tight-window ordered subsequence match (e.g. "设计规范" matches
// "设计及交互规范", "gmw" matches "Game Maker Weekly").
// Returned offsets are rune indices into textLower.
func fuzzyMatch(textLower, token string) (bool, int, int) {
	if textLower == "" || token == "" {
		return false, 0, 0
	}
	if idx := strings.Index(textLower, token); idx >= 0 {
		start := len([]rune(textLower[:idx]))
		end := start + len([]rune(token))
		return true, start, end
	}

	tRunes := []rune(token)
	if len(tRunes) < 2 {
		return false, 0, 0
	}
	sRunes := []rune(textLower)
	// Allow at most a small gap per character so long summaries don't match
	// arbitrary unrelated characters scattered across paragraphs.
	maxSpan := len(tRunes)*4 + 6
	if maxSpan > 48 {
		maxSpan = 48
	}
	maxGap := 8

	bestStart, bestEnd := -1, -1
	bestSpan := maxSpan + 1
	for i := 0; i < len(sRunes); i++ {
		if sRunes[i] != tRunes[0] {
			continue
		}
		ti := 1
		prev := i
		limit := i + maxSpan
		if limit > len(sRunes) {
			limit = len(sRunes)
		}
		for j := i + 1; j < limit && ti < len(tRunes); j++ {
			if j-prev-1 > maxGap {
				break
			}
			if sRunes[j] == tRunes[ti] {
				prev = j
				ti++
			}
		}
		if ti == len(tRunes) {
			span := prev - i + 1
			if span < bestSpan {
				bestSpan = span
				bestStart = i
				bestEnd = prev + 1
				if bestSpan == len(tRunes) {
					break
				}
			}
		}
	}
	if bestStart >= 0 {
		return true, bestStart, bestEnd
	}
	return false, 0, 0
}

var (
	mdLinkRe      = regexp.MustCompile(`\[([^\]]+)\]\([^)]+\)`)
	mdTableSepRe  = regexp.MustCompile(`(?m)^\s*\|?[\s:-]+\|[\s|:-]*$`)
	mdHeadingRe   = regexp.MustCompile(`(?m)^\s*#{1,6}\s+`)
	mdListRe      = regexp.MustCompile(`(?m)^\s*(?:[-*+]|\d+\.)\s+`)
	mdBlockqRe    = regexp.MustCompile(`(?m)^\s*>\s?`)
	mdDecorRe     = regexp.MustCompile("(\\*\\*|__|~~|`)")
)

// stripMarkdownForSearch turns Markdown minutes into readable single-spaced
// plain text so both matching and snippet excerpts stay clean.
func stripMarkdownForSearch(md string) string {
	if strings.TrimSpace(md) == "" {
		return ""
	}
	s := mdLinkRe.ReplaceAllString(md, "$1")
	s = mdTableSepRe.ReplaceAllString(s, " ")
	s = mdHeadingRe.ReplaceAllString(s, "")
	s = mdListRe.ReplaceAllString(s, "")
	s = mdBlockqRe.ReplaceAllString(s, "")
	s = mdDecorRe.ReplaceAllString(s, "")
	s = strings.ReplaceAll(s, "|", " ")

	var b strings.Builder
	b.Grow(len(s))
	prevSpace := true
	for _, r := range s {
		if unicode.IsSpace(r) {
			if !prevSpace {
				b.WriteByte(' ')
				prevSpace = true
			}
			continue
		}
		b.WriteRune(r)
		prevSpace = false
	}
	return strings.TrimSpace(b.String())
}

func buildSnippet(plain string, matchStart, matchLen, maxRunes int) string {
	runes := []rune(plain)
	n := len(runes)
	if n == 0 {
		return ""
	}
	if matchStart < 0 {
		matchStart = 0
	}
	if matchStart >= n {
		matchStart = n - 1
	}
	if matchLen < 1 {
		matchLen = 1
	}
	if n <= maxRunes {
		return plain
	}
	lead := maxRunes / 3
	start := matchStart - lead
	if start < 0 {
		start = 0
	}
	end := start + maxRunes
	if end > n {
		end = n
		start = max(0, end-maxRunes)
	}
	// Keep the entire matched span inside the window when possible.
	if matchStart+matchLen > end && matchLen < maxRunes {
		end = min(n, matchStart+matchLen+12)
		start = max(0, end-maxRunes)
	}
	prefix := ""
	if start > 0 {
		prefix = "…"
	}
	suffix := ""
	if end < n {
		suffix = "…"
	}
	return prefix + strings.TrimSpace(string(runes[start:end])) + suffix
}
