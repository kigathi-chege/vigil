# bash completion for vigil
_vigil() {
  local cur prev cmds
  cur="${COMP_WORDS[COMP_CWORD]}"
  prev="${COMP_WORDS[COMP_CWORD-1]}"
  cmds="top why tree groups history watch act ignore unignore status explain install-service remove-service help version"
  if [[ $COMP_CWORD -eq 1 ]]; then
    COMPREPLY=($(compgen -W "$cmds" -- "$cur")); return
  fi
  case "$prev" in
    --by) COMPREPLY=($(compgen -W "cpu memory swap" -- "$cur")); return ;;
    --kind) COMPREPLY=($(compgen -W "app container terminal service system project" -- "$cur")); return ;;
    --since) COMPREPLY=($(compgen -W "10m 30m 1h 2h 6h 12h 1d 7d" -- "$cur")); return ;;
  esac
  case "${COMP_WORDS[1]}" in
    act)
      if [[ $COMP_CWORD -eq 3 ]]; then COMPREPLY=($(compgen -W "pause resume end kill stop restart" -- "$cur")); return; fi ;;
  esac
  COMPREPLY=($(compgen -W "--json --no-daemon --once --all --expand --by --kind --since --yes -n --help" -- "$cur"))
}
complete -F _vigil vigil
