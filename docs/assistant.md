# Assistant and conversations

Settings go in `~/.config/lares/config.toml`.

## Name and languages

```toml
[assistant]
name = "Jeeves"
languages = ["en", "fr"]
```

`languages` lists the languages Lares speaks. It replies in the language you use, and the
text-to-speech service gets that language to pick the voice. The first is the default, and the
default list is `["en"]`. Voices exist for `en` and `fr`, and the French voice is a 63 MB download.

## Conversations

Lares remembers the conversation across turns, reconnects and restarts, including turns you
cancelled. Each device has its own conversation by default. With `scope = "house"` all devices share
one, and a device waits for another's turn to end before its own starts. A conversation ends after
`idle_timeout_min` minutes without a turn (default 240), and the next turn starts a new one.

```toml
[conversation]
scope = "house"
idle_timeout_min = 60
```

The transcripts are kept in Lares' database. Claude Code also keeps its own copy under
`~/.claude/projects`.
