# OpenClaw 2026.12.16 upstream review

The deployed Mattermost 12.15 source is `08ec6303115`. The official comparison
runs from `5a832c27afe8ceb5d5b6b5c215d6f2199bf7d7a8` to
`012a4574c4f1eb233ebdcdf75fc0b4fcd9786c76`. The latter matches the peeled
`v2026.12.16` tag (`2008d4ddb4408924385b07b45d2c8f283f0ac878`) and the
published SDK's `dist/build-info.json`. The registry and lockfile agree on
`sha512-mhLE3PUWgGa3Uemsh3ZMEGFV382XaVJAp+ithRkh4kGlp7Rc8fkNzsQ3JOP7PquJGr8n/bcGkNoicWlB/mnQXw==`.

## Delivery

The [release notes](https://docs.openclaw.ai/releases/2026.12.16) describe
splitting long text without a file. The standalone sender uses the same SDK
Markdown splitter as attachment captions and applies the smaller of the
account and observed server limits. The HTTP regression checks thread roots,
first-post controls, receipt kinds and ordered IDs. The slash model picker
and pending approval each track one editable post and request `singlePost`.

## Channel comparison

- Discord treats changes anywhere under `channels.modelByChannel` as live.
  Mattermost reads current config when handling model commands. Both setup
  and runtime now cover adding or removing the entire map, including edits
  to sibling channel entries. Account transport changes retain scoped restart.
- Feishu accepts `caption` for its attachment `thread-reply` action. The
  Mattermost reply path already forwards the host's media caption and root.
- LINE drops a chat ID used as a thread ID. Mattermost receipts use the reply
  root. Matrix's filename fallback and Telegram's token and migration changes
  depend on those providers' message and account schemas.

## Task cards

An exec wake can receive a live yield or activity event before the committed
assistant record identifies its run. Keep bounded observations on that input
and apply matching events after admission. The parallel wake regression checks
that another run's process stays off the card and a sibling wake can still
resume the branch using its pending exec receipt.

For a notifier that requires a saved plan, admission pairs the committed
`progress_card` call with a successful live revision by run and tool call ID.
The regression covers both event orders and rejects a foreign run reusing
the same tool call ID.
