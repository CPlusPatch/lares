# Home Assistant

Lares can offer each request to Home Assistant's conversation agent before Claude sees it. If Home
Assistant handles it, like "turn off the kitchen light", its reply is spoken and Claude isn't
called. If it doesn't handle the request, fails or takes over 2 seconds, Claude answers. Claude
learns of the requests Home Assistant handled at the start of its next turn in the same
conversation. That memory is lost when the core restarts. "Start over" clears it.

Create a long-lived access token in your Home Assistant profile and save it in a file only you can
read (`chmod 600`). Then set the URL and the file in `~/.config/lares/config.toml`:

```toml
[home_assistant]
url = "http://homeassistant.local:8123"
token_file = "/home/you/.config/lares/ha-token"
agent_id = "conversation.home_assistant" # the default
fast_path = true                         # false turns it off
min_confidence = 0.5                     # skips spoken requests heard with less
```

`url` and `token_file` go together. `min_confidence` is the speech-to-text confidence, from 0 to 1.
Typed requests have none, so they are always offered.
