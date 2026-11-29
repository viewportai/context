# The skill-loading trace: the real quickstart program, run as is. Regenerate with scripts/capture-visuals.sh.
Output docs/assets/context-quickstart.gif

Set Shell "bash"
Set Theme "GitHub Dark"
Set FontSize 14
Set Width 1480
Set Height 350
Set Padding 24
Set TypingSpeed 35ms

# A neutral demo shell: no real home, user or machine names in any frame. Node's type-stripping
# ExperimentalWarning (documented in the README) is silenced so the frames show only the program's output.
Env HOME "/tmp/demo"
Env USER "demo"
Env PS1 "$ "
Env BASH_SILENCE_DEPRECATION_WARNING "1"
Env NODE_OPTIONS "--disable-warning=ExperimentalWarning"

Hide
Type "cd examples/ts/quickstart && clear"
Enter
Show

Sleep 600ms
Type "node --experimental-strip-types main.ts"
Sleep 700ms
Enter
Sleep 7s
