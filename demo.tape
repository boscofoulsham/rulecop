# VHS script for the README GIF: https://github.com/charmbracelet/vhs
# Run from the repo root:  vhs demo.tape
# It builds a throwaway repo from test/fixtures in a temp HOME (your real ~/.claude is not touched)
# and runs rulecop against the fixture Claude Code session, in the README quickstart order:
# init, check, then the opt-in hook steps (confirm, hook install dry run).

Output demo.gif
Set Shell "bash"
Set FontSize 15
Set Width 1280
Set Height 860
Set Padding 20
Set TypingSpeed 40ms

Hide
Type `export RULECOP_SRC="$PWD" HOME="$(mktemp -d)" && node scripts/make-demo.js "$HOME/invoice-api" --home "$HOME" >/dev/null && cd "$HOME/invoice-api" && alias rulecop="node $RULECOP_SRC/bin/rulecop.js" && clear`
Enter
Sleep 1s
Show

Type "cat CLAUDE.md | sed -n '17,24p;37,41p'"
Enter
Sleep 2s

Type "rulecop init | head -18"
Enter
Sleep 3s

Type "clear && rulecop check | head -24"
Enter
Sleep 6s

Type "clear && rulecop confirm | head -16"
Enter
Sleep 4s

Type "clear && rulecop confirm no-force-push protect-prisma-migrations && rulecop hook install | head -14"
Enter
Sleep 4s
