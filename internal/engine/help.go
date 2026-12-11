package engine

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"regexp"
	"slices"
	"strings"
)

// helpSuggestions completes a command carapace has no completer for from
// its --help output (zsh's _gnu_generic does the same for flags): flags for
// a dashed word, the subcommands it lists where one may stand, files
// otherwise and for a --flag=value. Subcommands nest: `tool sub --help`
// documents sub's own flags and subcommands, and runs only for a sub the
// level above lists.
func helpSuggestions(cfg Config, c *Context) (*Candidates, error) {
	if !cfg.HelpFlags {
		return valueFiles(c.FetchPrefix), nil
	}
	help, err := helpCandidates(cfg, c.Words[0], nil)
	if err != nil {
		return nil, err
	}
	var subs []string
	positional := false
	for _, w := range c.Words[1 : len(c.Words)-1] {
		if strings.HasPrefix(w, "-") {
			continue
		}
		if !hasCommand(help, w) {
			positional = true // an operand: no subcommand follows
			break
		}
		subs = append(subs, w)
		if help, err = helpCandidates(cfg, c.Words[0], subs); err != nil {
			return nil, err
		}
	}
	if strings.HasPrefix(c.Current, "-") {
		if !strings.Contains(c.Current, "=") {
			if flags := withPrefix(help, c.FetchPrefix, ItemFlag); len(flags.Items) > 0 {
				return flags, nil
			}
		}
		return valueFiles(c.FetchPrefix), nil
	}
	files := fileCandidates(c.FetchPrefix)
	if positional || c.FetchPrefix != "" {
		return files, nil
	}
	out := withPrefix(help, "", "")
	out.Items = append(out.Items, files.Items...)
	out.Nospace = files.Nospace
	return out, nil
}

func hasCommand(c *Candidates, name string) bool {
	for _, it := range c.Items {
		if it.Kind == "" && it.Value == name {
			return true
		}
	}
	return false
}

// valueFiles lists files for the word, or for the value of a --flag=value.
func valueFiles(prefix string) *Candidates {
	i := strings.IndexByte(prefix, '=')
	if !strings.HasPrefix(prefix, "-") || i < 0 {
		return fileCandidates(prefix)
	}
	c := fileCandidates(prefix[i+1:])
	for j := range c.Items {
		c.Items[j].Value = prefix[:i+1] + c.Items[j].Value
	}
	return c
}

// helpCandidates lists the flags and subcommands `name subs... --help`
// documents. Only programs found in PATH are asked, and only those
// helpRunnable allows: never scripts, which may ignore --help and do their
// work instead, nor Windows GUI programs. The result is cached for as long
// as the executable does not change.
func helpCandidates(cfg Config, name string, subs []string) (*Candidates, error) {
	if strings.ContainsAny(name, `/\`) {
		return &Candidates{}, nil
	}
	path, err := exec.LookPath(name)
	if err != nil {
		return &Candidates{}, nil
	}
	st, err := os.Stat(path)
	if err != nil || !helpRunnable(path) {
		return &Candidates{}, nil
	}
	key := append([]string{"help", path, fmt.Sprint(st.ModTime().UnixNano(), st.Size())}, subs...)
	return cached(cfg, cacheMaxAge, key, func() (*Candidates, error) {
		ctx, cancel := context.WithTimeout(context.Background(), cfg.Timeout)
		defer cancel()
		cmd := exec.CommandContext(ctx, path, append(slices.Clone(subs), "--help")...)
		cmd.Stdin = nil // /dev/null: nothing waits for input
		cmd.Env = append(os.Environ(), "NO_COLOR=1", "TERM=dumb", "COLUMNS=200", "PAGER=cat")
		// Many print help to stderr and exit non-zero. A program that
		// ignores --help and streams output (yes) is cut off at the cap.
		var out capped
		cmd.Stdout, cmd.Stderr = &out, &out
		_ = cmd.Run()
		return &Candidates{Items: parseHelp(string(out.buf))}, nil
	})
}

// helpCap bounds the --help output read; real help texts are a few KiB.
const helpCap = 1 << 20

// capped keeps the first helpCap bytes written to it and then fails the
// write, which ends the copy from the program's output.
type capped struct{ buf []byte }

func (c *capped) Write(p []byte) (int, error) {
	if len(c.buf)+len(p) > helpCap {
		c.buf = append(c.buf, p[:helpCap-len(c.buf)]...)
		return 0, errHelpCap
	}
	c.buf = append(c.buf, p...)
	return len(p), nil
}

var errHelpCap = errors.New("--help output over the cap")

var (
	ansiEscape = regexp.MustCompile(`\x1b\[[0-9;?]*[A-Za-z]`)
	flagName   = regexp.MustCompile(`^--?[A-Za-z0-9][A-Za-z0-9_.-]*$`)
	// Two spaces or a tab end the flag spec and start its description.
	specEnd = regexp.MustCompile(`\s{2,}|\t`)
	// A command section heading: "COMMANDS", "Available Commands:", "Main
	// commands:", "Subcommands: a, b, c" (the list inline).
	commandHeading = regexp.MustCompile(`(?i)^((?:[a-z]+ )*(?:sub)?commands)\s*:?\s*(.*)$`)
	commandName    = regexp.MustCompile(`^[a-z][a-z0-9_.:-]*$`)
)

// parseHelp reads the flags and subcommands of --help output. A flag line
// is indented and starts with "-": flag spellings separated by commas or
// spaces, then two spaces and a description:
//
//	-p, --print                 Non-interactive mode
//	    --model=<value>         Model to use
//	-o FILE, --output[=FILE]    Write to FILE
//
// The value placeholder ("=<value>", " FILE") is not part of the item:
// accepting a flag inserts it followed by a space, which parsers that take
// "--flag=value" also accept as "--flag value". Subcommands are the lines
// of a command section (see commandHeading), tagged with its heading:
//
//	COMMANDS
//	  config         Manage configuration settings
//	  plugin|plugins [name]  Manage plugins
func parseHelp(text string) []Item {
	var items []Item
	seen := map[string]bool{}
	add := func(it Item) {
		if !seen[it.Value] {
			seen[it.Value] = true
			items = append(items, it)
		}
	}
	section := "" // the command section's tag, "" outside one
	for line := range strings.SplitSeq(ansiEscape.ReplaceAllString(text, ""), "\n") {
		line = strings.TrimRight(line, "\r")
		trimmed := strings.TrimLeft(line, " ")
		indent := len(line) - len(trimmed)
		switch {
		case trimmed == "":
		case indent == 0:
			section = ""
			if m := commandHeading.FindStringSubmatch(trimmed); m != nil {
				section = strings.ToLower(m[1])
				for _, name := range inlineCommands(m[2]) {
					add(Item{Value: name, Tag: section})
				}
			}
		case strings.HasPrefix(trimmed, "-"):
			spec, desc := splitSpec(trimmed)
			for tok := range strings.FieldsSeq(strings.ReplaceAll(spec, ",", " ")) {
				name := tok
				if i := strings.IndexAny(tok, "=[<"); i > 0 {
					name = tok[:i]
				}
				if flagName.MatchString(name) {
					add(Item{Value: name, Description: desc, Kind: ItemFlag})
				}
			}
		case section != "" && indent <= 8: // deeper lines continue a description
			spec, desc := splitSpec(trimmed)
			for _, name := range commandSpec(spec) {
				add(Item{Value: name, Description: desc, Tag: section})
			}
		}
	}
	return items
}

func splitSpec(s string) (spec, desc string) {
	if loc := specEnd.FindStringIndex(s); loc != nil {
		return s[:loc[0]], strings.TrimSpace(s[loc[1]:])
	}
	return s, ""
}

// commandSpec returns the names a command line's spec gives: "config",
// "plugin|plugins", "list, ls", each optionally followed by argument
// placeholders ("[path]", "<name>"). Anything else ("omp agents unpack",
// an example) is not a command line.
func commandSpec(spec string) []string {
	var names []string
	toks := strings.Fields(spec)
	i := 0
	for ; i < len(toks); i++ {
		more := strings.HasSuffix(toks[i], ",")
		for name := range strings.SplitSeq(strings.TrimSuffix(toks[i], ","), "|") {
			if !commandName.MatchString(name) {
				return nil
			}
			names = append(names, name)
		}
		if !more {
			break
		}
	}
	for _, t := range toks[min(i+1, len(toks)):] {
		if !strings.HasPrefix(t, "[") && !strings.HasPrefix(t, "<") && !strings.HasPrefix(t, "...") {
			return nil
		}
	}
	return names
}

// inlineCommands reads a heading's inline list ("mcp, serve, stop"): only
// a comma list of command names counts.
func inlineCommands(s string) []string {
	if !strings.Contains(s, ",") {
		return nil
	}
	var names []string
	for name := range strings.SplitSeq(s, ",") {
		name = strings.TrimSpace(name)
		if !commandName.MatchString(name) {
			return nil
		}
		names = append(names, name)
	}
	return names
}

// withPrefix keeps the items of kind that continue prefix (the typed
// dashes); kind "" keeps the subcommands.
func withPrefix(c *Candidates, prefix string, kind ItemKind) *Candidates {
	out := *c
	out.Items = nil
	for _, it := range c.Items {
		if it.Kind == kind && strings.HasPrefix(it.Value, prefix) {
			out.Items = append(out.Items, it)
		}
	}
	return &out
}
