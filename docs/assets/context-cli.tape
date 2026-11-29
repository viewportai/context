# What the model sees per request, before and after a skill loads: the real CLI on the quickstart skills.
# Regenerate with scripts/capture-visuals.sh.
Output docs/assets/context-cli.gif

Set Shell "bash"
Set Theme "GitHub Dark"
Set FontSize 14
Set Width 940
Set Height 610
Set Padding 24
Set TypingSpeed 35ms

Env HOME "/tmp/demo"
Env USER "demo"
Env PS1 "$ "
Env BASH_SILENCE_DEPRECATION_WARNING "1"

# viewport-context is the package's bin (ts/dist/cli.js), run from the build in this clone.
Hide
Type `cd examples/ts/quickstart && viewport-context() { node ../../../ts/dist/cli.js "$@"; } && clear`
Enter
Show

Sleep 600ms
Type "viewport-context inspect skills"
Sleep 500ms
Enter
Sleep 3500ms
Type `viewport-context prompt skills --input "My order A-1001 arrived damaged." | head -7`
Sleep 500ms
Enter
Sleep 3s
Type "viewport-context prompt skills --load refunds | head -7"
Sleep 500ms
Enter
Sleep 6s
