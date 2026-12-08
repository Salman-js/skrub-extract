# Regenerates docs/demo.gif — requires:
#   npm ci && npm run build
#   npx playwright install chromium
#   skrub-extract on PATH (e.g. ln -s "$(pwd)/bin/skrub-extract.js" ~/.local/bin/skrub-extract)
#   vhs, ttyd, ffmpeg, jq
#
#   vhs docs/demo.tape

Output docs/demo.gif

Require skrub-extract
Require jq
Require node

Set Shell "bash"
Set FontSize 18
Set FontFamily "JetBrains Mono, DejaVu Sans Mono, monospace"
Set Width 1000
Set Height 560
Set Padding 18
Set Theme "Catppuccin Mocha"
Set WindowBar "Colorful"
Set WindowBarSize 36
Set BorderRadius 8
Set Framerate 12
Set PlaybackSpeed 2
Set TypingSpeed 22ms

Hide
Type `export PATH="$HOME/.local/bin:$HOME/go/bin:$PATH"`
Enter
Type `rm -rf /tmp/skrub-demo && clear`
Enter
Sleep 300ms
Show

Type "skrub-extract https://stripe.com --out /tmp/skrub-demo"
Sleep 300ms
Enter

# Wall-clock capture is typically ~15–25s; PlaybackSpeed shortens the GIF.
Sleep 26s

Type "clear"
Enter
Sleep 200ms

Type `jq -r '"\(.pageTitle)\n\(.tokens.colors|length) colors · \(.components|length) components · fonts: \(.tokens.fonts|join(", "))\n\ntop colors:\n" + ([.tokens.colors[:4][]|"  \(.value)  ×\(.count)"]|join("\n")) + "\n\nsample components:\n" + ([.components[:4][]|"  \(.kind)  \(.name)"]|join("\n"))' /tmp/skrub-demo/result.json`
Sleep 250ms
Enter
Sleep 4s
