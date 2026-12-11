package engine

import (
	"sort"
	"strings"
	"sync"
	"unicode"
	"unicode/utf8"

	"github.com/junegunn/fzf/src/algo"
	"github.com/junegunn/fzf/src/util"
)

// Match is a candidate that matched the pattern.
type Match struct {
	Item
	// Positions are rune offsets into Item.Label() to highlight.
	Positions []int
	prefix    bool // starts with the pattern, ignoring case
	exact     bool // starts with the pattern exactly as typed
	tier      int  // tagTier of the item's tag: main commands before low-level ones
	alias     bool // another spelling of a command listed under its own name
	known     bool // a command carapace describes (git), before ones it does not (gio)
	whole     bool // the whole value as typed (sh, not shasum)
	score     int
}

var initAlgo = sync.OnceFunc(func() { algo.Init("default") })

// Filter ranks items against pattern with fzf's FuzzyMatchV2, ignoring case
// (as Fig does: "REA" finds "react/") and diacritics. Prefix matches rank
// first, as a completion menu should list what the user is literally typing
// before fuzzy hits, and among them those in the typed case (-L before -l
// for "L"), the value typed in full (sh before shasum), then recently
// accepted ones (recent maps values to their most-recent-first rank, see
// LoadRecent), then main commands before low-level ones (tagTier), a
// command's own name before its aliases (aliases) and, among commands,
// those carapace knows before others. An empty pattern keeps the
// backend's order.
func Filter(items []Item, fetchPrefix, pattern string, recent map[string]int) []Match {
	initAlgo()
	pat := algo.NormalizeRunes([]rune(strings.ToLower(pattern)))
	slab := util.MakeSlab(100*1024, 2048)

	matches := make([]Match, 0, len(items))
	var alias map[int]bool
	if len(pat) > 0 {
		alias = aliases(items)
	}
	for i, it := range items {
		// Match the part of the value after the fetched prefix: that is what
		// the pattern was typed against.
		text := strings.TrimPrefix(it.Value, fetchPrefix)
		m := Match{Item: it, prefix: true, tier: tagTier(it.Tag), alias: alias[i], known: it.Kind == ItemCmd && it.Description != ""}
		if len(pat) > 0 {
			chars := util.ToChars([]byte(text))
			res, _ := algo.FuzzyMatchV2(false, true, true, &chars, pat, false, slab)
			if res.Start < 0 {
				continue
			}
			m.score = res.Score
			m.prefix = strings.HasPrefix(strings.ToLower(text), strings.ToLower(pattern))
			m.exact = strings.HasPrefix(text, pattern)
			m.whole = text == pattern
			m.Positions = highlight(it.Label(), pat, slab)
		}
		matches = append(matches, m)
	}
	if len(pat) == 0 {
		return matches
	}
	sort.SliceStable(matches, func(i, j int) bool {
		a, b := matches[i], matches[j]
		if a.prefix != b.prefix {
			return a.prefix
		}
		if a.exact != b.exact {
			return a.exact
		}
		if a.whole != b.whole {
			return a.whole
		}
		ra, aok := recent[a.Value]
		rb, bok := recent[b.Value]
		if aok != bok {
			return aok
		}
		if aok && ra != rb {
			return ra < rb
		}
		if a.tier != b.tier {
			return a.tier < b.tier
		}
		if a.alias != b.alias {
			return b.alias
		}
		if a.known != b.known && a.Kind == ItemCmd && b.Kind == ItemCmd {
			return a.known
		}
		if a.score != b.score {
			return a.score > b.score
		}
		return len(a.Value) < len(b.Value)
	})
	return matches
}

// tagTier orders carapace's command groups by the words of the tag: 0 for
// the commands a tool calls main or common ("main commands", "common
// commands"), 2 for those it marks as secondary ("low-level helper
// commands", "legacy commands"), 1 for every other tag (flags, files,
// branches, and "other commands", carapace's tag for ungrouped commands).
func tagTier(tag string) int {
	tier := 1
	for _, w := range strings.Fields(strings.ToLower(tag)) {
		switch w {
		case "low-level", "legacy", "deprecated", "plumbing", "ancillary":
			return 2
		case "main", "common", "porcelain":
			tier = 0
		}
	}
	return tier
}

// aliases marks the items that are other spellings of a command. Backends
// list a command and its aliases as separate items with one description
// (npm: run, rum, run-script "Run arbitrary package scripts"; git: add,
// stage "Add file contents to the index"). The shortest spelling the
// description names as a word, also in the plural ("skill" for "manage
// skills"), is the command's own name and ranks first; when the
// description names none of them, none is marked.
func aliases(items []Item) map[int]bool {
	groups := map[[2]string][]int{}
	for i, it := range items {
		if it.Description != "" {
			k := [2]string{it.Tag, it.Description}
			groups[k] = append(groups[k], i)
		}
	}
	marked := map[int]bool{}
	for k, idx := range groups {
		if len(idx) < 2 {
			continue
		}
		words := map[string]bool{}
		for _, w := range strings.FieldsFunc(strings.ToLower(k[1]), func(r rune) bool {
			return !unicode.IsLetter(r) && !unicode.IsDigit(r) && r != '-' && r != '_'
		}) {
			words[w] = true
		}
		named := -1
		for _, i := range idx {
			v := strings.ToLower(items[i].Value)
			if (words[v] || words[v+"s"]) && (named < 0 || len(v) < len(items[named].Value)) {
				named = i
			}
		}
		if named < 0 {
			continue
		}
		for _, i := range idx {
			if i != named {
				marked[i] = true
			}
		}
	}
	return marked
}

// CommonPrefix returns the longest prefix (case-sensitive) that every
// match continues, after fetchPrefix, when all of them are prefix matches,
// there are two or more and it is longer than pattern: what Tab can insert
// without choosing between them.
func CommonPrefix(matches []Match, fetchPrefix, pattern string) (string, bool) {
	if len(matches) < 2 {
		return "", false
	}
	lcp := strings.TrimPrefix(matches[0].Value, fetchPrefix)
	for _, m := range matches {
		if !m.prefix {
			return "", false
		}
		v := strings.TrimPrefix(m.Value, fetchPrefix)
		n := 0
		for n < len(lcp) && n < len(v) && lcp[n] == v[n] {
			n++
		}
		lcp = lcp[:n]
	}
	// Never split a UTF-8 sequence.
	for len(lcp) > 0 && !utf8.ValidString(lcp) {
		lcp = lcp[:len(lcp)-1]
	}
	if len(lcp) <= len(pattern) {
		return "", false
	}
	return lcp, true
}

// highlight returns the matched rune positions within the label, which may
// differ from the matched text (e.g. a basename display of a path value).
func highlight(label string, pat []rune, slab *util.Slab) []int {
	chars := util.ToChars([]byte(label))
	res, pos := algo.FuzzyMatchV2(false, true, true, &chars, pat, true, slab)
	if res.Start < 0 || pos == nil {
		return nil
	}
	p := append([]int(nil), (*pos)...)
	sort.Ints(p)
	return p
}
