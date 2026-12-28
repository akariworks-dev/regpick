# Regpick completion for zsh
_regpick() {
  local word i route='' pending='' files=0
  local -a choices
  choices=()
  emulate -L zsh
  local cur="$PREFIX"
  for ((i=2; i<CURRENT; i++)); do
    word="${words[i]}"
    if [[ -n $pending ]]; then
      if [[ $word != = ]]; then pending=''; fi
      continue
    fi
    case "$word" in
      --) return 0 ;;
      --max-rows|--tsconfig|--cwd|--from|--expect-plan|--candidate|--format|--type|--registry|--exclude|--select) pending="$word" ;;
      -*) ;;
      *) route="${route:+$route:}$word" ;;
    esac
  done
  if [[ $cur == --*=* && -z $pending ]]; then
    pending="${cur%%=*}"
    compset -P '*='
    cur="$PREFIX"
  fi
  if [[ -n $pending ]]; then
    case "$pending:$route" in
      --type:create:plugin*) choices=(source transform resource) ;;
      --format:review*) choices=(markdown json) ;;
      --format:pack*|--format:validate*) choices=(shadcn) ;;
      --cwd:*|--candidate:*|--tsconfig:*) files=1 ;;
    esac
  elif [[ $cur == -* ]]; then
    case "$route" in
      '') choices=(--help --version --cwd --json) ;;
      completion|completion:*) choices=(--cwd --help) ;;
      review|review:*) choices=(--cwd --help --candidate --offline --check --format --max-rows) ;;
      conflicts:add|conflicts:add:*) choices=(--cwd --help --offline --json --check) ;;
      conflicts|conflicts:*) choices=(--cwd --help --offline --json --check --registry --exclude --merge) ;;
      cache:list|cache:list:*) choices=(--cwd --help --json) ;;
      cache:clean|cache:clean:*) choices=(--cwd --help --yes --http-only) ;;
      cache|cache:*) choices=(--cwd --help --json --yes --http-only) ;;
      doctor|doctor:*) choices=(--cwd --help --bases --json) ;;
      status|status:*) choices=(--cwd --help --json) ;;
      preview:add|preview:add:*) choices=(--cwd --help --save-base --no-save-base --portable --cache --offline --no-install --diff --typecheck --tsconfig --yes --all --overwrite --select --json) ;;
      add|add:*) choices=(--cwd --help --save-base --no-save-base --portable --cache --offline --no-install --dry-run --diff --typecheck --tsconfig --yes --all --overwrite --select --json) ;;
      preview:track|preview:track:*) choices=(--cwd --help --bases --portable --from --diff --json --yes --offline --cache) ;;
      track|track:*) choices=(--cwd --help --bases --portable --from --dry-run --diff --json --yes --offline --cache) ;;
      init|init:*) choices=(--cwd --help --yes --force) ;;
      create:registry|create:registry:*) choices=(--cwd --help --dry-run --yes) ;;
      create|create:*) choices=(--cwd --help --type --dry-run --yes) ;;
      config:show|config:show:*) choices=(--cwd --help) ;;
      config:get|config:get:*) choices=(--cwd --help) ;;
      config|config:*) choices=(--cwd --help --dry-run --yes) ;;
      registry:list|registry:list:*) choices=(--cwd --help) ;;
      registry:get|registry:get:*) choices=(--cwd --help) ;;
      registry|registry:*) choices=(--cwd --help --dry-run --yes) ;;
      list|list:*) choices=(--cwd --help --cache --offline --json) ;;
      validate|validate:*) choices=(--cwd --help --cache --offline --format --registry --select --json) ;;
      preview:remove|preview:remove:*) choices=(--cwd --help --registry --yes --json) ;;
      remove|remove:*) choices=(--cwd --help --registry --yes --dry-run --json) ;;
      pack|pack:*) choices=(--cwd --help --force --format --registry --select) ;;
      preview:update|preview:update:*) choices=(--cwd --help --save-base --portable --merge --candidate --cache --offline --no-install --diff --check --explain --typecheck --tsconfig --yes --all --overwrite --json --registry --exclude) ;;
      update|update:*) choices=(--cwd --help --save-base --portable --merge --expect-plan --candidate --cache --offline --no-install --dry-run --diff --check --explain --typecheck --tsconfig --yes --all --overwrite --json --registry --exclude) ;;
      *) choices=(--help) ;;
    esac
  else
    case "$route" in
      '') choices=(completion review conflicts cache doctor status add track init create config registry list validate remove pack update demo preview help) ;;
      help) choices=(completion review conflicts cache doctor status add track init create config registry list validate remove pack update demo preview start) ;;
      preview) choices=(add track update remove) ;;
      completion) choices=(bash zsh) ;;
      cache) choices=(list clean) ;;
      conflicts) choices=(add update) ;;
      create) choices=(registry plugin) ;;
      config) choices=(show get set unset) ;;
      registry) choices=(list get add set remove) ;;
      config:get|config:set|config:unset) choices=(install.packageManager install.overwritePolicy registry.preferManifestTarget) ;;
      config:set:install.packageManager) choices=(auto npm pnpm yarn bun) ;;
      config:set:install.overwritePolicy) choices=(prompt skip overwrite) ;;
      config:set:registry.preferManifestTarget) choices=(true false) ;;
      add|preview:add|track|preview:track|conflicts:add|list|validate|pack|pack:*|review) files=1 ;;
    esac
  fi
  if (( files )); then
    _files
    return
  fi
  if (( ${#choices[@]} )); then compadd -- "${choices[@]}"; fi
}
compdef _regpick regpick
