#!/usr/bin/env bash
# Configure and start self-hosted Circle (gateway + agent).
#
#   ./setup.sh                                              ask step by step
#   ./setup.sh --model openai/gpt-6-luna --key sk-... -y    no questions
#   ./setup.sh -m local/qwen3:8b --base-url http://host.docker.internal:11434/v1 -y
#
# Writes two files, then runs `docker compose up -d`:
#   config/config.json  the model, its reasoning effort, a custom endpoint, and provider keys. The
#                       gateway imports it when it starts (again whenever it changes), hands the keys
#                       to the agent's credential store and removes them from the file. After that,
#                       change things in the client's settings (设置 → 模型).
#   .env                deployment only: port, time zone, agent image.
# Keys found in an older .env are moved into config.json, since the agent no longer reads .env.
set -euo pipefail
cd "$(dirname "$0")"

ENV_FILE=.env
CONFIG_DIR=config
CONFIG_FILE=$CONFIG_DIR/config.json
AGENT_REPO=../circle-agent

usage() {
  cat <<'EOF'
用法: ./setup.sh [选项]

不带选项时逐项询问；带了的选项不再询问。已有的配置作为默认值。

  -m, --model REF        模型，写成 provider/model，例如 openai/gpt-6-luna、anthropic/claude-haiku-5-5、
                         google/gemini-flash-lite-latest、deepseek/deepseek-flash、openrouter/openai/gpt-6-luna；
                         自定义端点写成 <端点 id>/<模型 id>（配合 --base-url）
  -k, --key KEY          该供应商的 API key（只写进 config/config.json，导入后会从文件里删掉）
      --base-url URL     自定义端点地址，例如 http://host.docker.internal:11434/v1
      --api API          自定义端点协议: openai-completions（默认）| openai-responses | anthropic-messages
      --models LIST      自定义端点提供的模型 id，逗号分隔（默认就是 --model 里的那个）
  -r, --reasoning LEVEL  推理强度: off | minimal | low | medium | high | xhigh | max | default（由模型决定）
  -p, --port PORT        网关客户端入口的本机端口（默认 8080）
      --image IMAGE      agent 镜像（默认 circle-agent:dev）
      --tz TZ            时区（默认 Asia/Singapore）
  -y, --yes              不询问，没给的项用已有的值或默认值
      --no-start         只写配置，不启动
  -h, --help             显示本帮助
EOF
}

# ---- .env helpers ------------------------------------------------------------------------------
env_get() { # KEY -> value from .env, or empty
  [ -f "$ENV_FILE" ] || return 0
  K=$1 awk 'index($0, ENVIRON["K"] "=") == 1 { v = substr($0, length(ENVIRON["K"]) + 2) } END { print v }' "$ENV_FILE"
}

env_set() { # KEY VALUE: replace the KEY= line, else uncomment "# KEY=", else append
  local key=$1 value=$2 tmp
  tmp=$(mktemp "${ENV_FILE}.XXXXXX")
  if grep -q "^${key}=" "$ENV_FILE"; then
    K=$key V=$value awk 'index($0, ENVIRON["K"] "=") == 1 && !d { print ENVIRON["K"] "=" ENVIRON["V"]; d = 1; next } { print }' "$ENV_FILE" >"$tmp"
  elif grep -q "^# *${key}=" "$ENV_FILE"; then
    K=$key V=$value awk '!d && $0 ~ "^# *" ENVIRON["K"] "=" { print ENVIRON["K"] "=" ENVIRON["V"]; d = 1; next } { print }' "$ENV_FILE" >"$tmp"
  else
    cat "$ENV_FILE" >"$tmp"
    printf '%s=%s\n' "$key" "$value" >>"$tmp"
  fi
  cat "$tmp" >"$ENV_FILE"
  rm -f "$tmp"
}

env_drop() { # KEY NOTE: replace an active KEY= line with a comment (the value is not kept)
  local key=$1 note=$2 tmp
  grep -q "^${key}=" "$ENV_FILE" || return 0
  tmp=$(mktemp "${ENV_FILE}.XXXXXX")
  K=$key N=$note awk 'index($0, ENVIRON["K"] "=") == 1 { print "# " ENVIRON["K"] "=  (" ENVIRON["N"] ")"; next } { print }' "$ENV_FILE" >"$tmp"
  cat "$tmp" >"$ENV_FILE"
  rm -f "$tmp"
}

# ---- config.json helpers -----------------------------------------------------------------------
json_str() { # VALUE -> a JSON string literal
  local s=$1
  s=${s//\\/\\\\}
  s=${s//\"/\\\"}
  s=${s//$'\t'/\\t}
  s=${s//$'\r'/\\r}
  s=${s//$'\n'/\\n}
  printf '"%s"' "$s"
}

config_get() { # FIELD -> a top-level string field of config.json as this script writes it
  [ -f "$CONFIG_FILE" ] || return 0
  sed -n "s/^  \"$1\": \"\\([^\"]*\\)\".*/\\1/p" "$CONFIG_FILE" | head -1
}

config_credentials() { # the raw "NAME": "value" lines of config.json's credentials block (not yet imported)
  [ -f "$CONFIG_FILE" ] || return 0
  awk '/^  "credentials": \{/ { inside = 1; next } inside && /^  \}/ { inside = 0 } inside { sub(/,$/, ""); sub(/^ +/, ""); print }' "$CONFIG_FILE"
}

# ---- providers --------------------------------------------------------------------------------
# Menu rows: route|label|key name|suggested model
PROVIDERS='openai|OpenAI|OPENAI_API_KEY|gpt-6-luna
anthropic|Anthropic Claude|ANTHROPIC_API_KEY|claude-haiku-5-5
google|Google Gemini|GEMINI_API_KEY|gemini-flash-lite-latest
deepseek|DeepSeek|DEEPSEEK_API_KEY|deepseek-flash
openrouter|OpenRouter（一个 key 用多家模型）|OPENROUTER_API_KEY|openai/gpt-6-luna
xai|xAI Grok|XAI_API_KEY|grok-4.3
mistral|Mistral|MISTRAL_API_KEY|mistral-small-latest
moonshotai|Moonshot Kimi|MOONSHOT_API_KEY|kimi-k2.6
zai|Z.ai GLM|ZAI_API_KEY|glm-5.3-flash
groq|Groq|GROQ_API_KEY|openai/gpt-oss-120b'
# Every key name the agent knows, for moving keys out of an older .env.
KNOWN_KEYS='OPENAI_API_KEY ANTHROPIC_API_KEY GEMINI_API_KEY DEEPSEEK_API_KEY OPENROUTER_API_KEY XAI_API_KEY MISTRAL_API_KEY GROQ_API_KEY CEREBRAS_API_KEY TOGETHER_API_KEY FIREWORKS_API_KEY HF_TOKEN NVIDIA_API_KEY AI_GATEWAY_API_KEY MOONSHOT_API_KEY ZAI_API_KEY MINIMAX_API_KEY'

provider_field() { # ROUTE FIELD(2..4)
  printf '%s\n' "$PROVIDERS" | awk -F'|' -v r="$1" -v f="$2" '$1 == r { print $f }'
}

provider_of() { # same rules as model-ref.ts
  local ref=$1
  case "$ref" in */*) printf '%s\n' "${ref%%/*}"; return ;; esac
  case "$(printf '%s' "$ref" | tr 'A-Z' 'a-z')" in
    gpt-* | chatgpt-* | o[0-9]*) echo openai ;;
    claude-*) echo anthropic ;;
    gemini-*) echo google ;;
    grok-*) echo xai ;;
    deepseek-*) echo deepseek ;;
    mistral* | ministral* | magistral* | codestral* | devstral*) echo mistral ;;
    kimi-*) echo moonshotai ;;
    glm-*) echo zai ;;
    *) echo openai ;;
  esac
}

custom_key_name() { printf 'CUSTOM_%s_API_KEY\n' "$(printf '%s' "$1" | tr 'a-z-' 'A-Z_')"; }

# ---- arguments ---------------------------------------------------------------------------------
MODEL='' KEY='' BASE_URL='' API='' MODELS='' REASONING='' PORT='' IMAGE='' TZ_VALUE='' YES=0 START=1 KEY_SET=0
while [ $# -gt 0 ]; do
  case "$1" in
    -m | --model) MODEL=${2:?--model 需要一个值}; shift 2 ;;
    -k | --key) KEY=${2:?--key 需要一个值}; KEY_SET=1; shift 2 ;;
    --base-url) BASE_URL=${2:?}; shift 2 ;;
    --api) API=${2:?}; shift 2 ;;
    --models) MODELS=${2:?}; shift 2 ;;
    -r | --reasoning) REASONING=${2:?}; shift 2 ;;
    -p | --port) PORT=${2:?}; shift 2 ;;
    --image) IMAGE=${2:?}; shift 2 ;;
    --tz) TZ_VALUE=${2:?}; shift 2 ;;
    -y | --yes) YES=1; shift ;;
    --no-start) START=0; shift ;;
    -h | --help) usage; exit 0 ;;
    *) echo "未知选项: $1（./setup.sh --help 查看用法）" >&2; exit 2 ;;
  esac
done
[ -t 0 ] || YES=1 # no terminal to ask on

ask() { # PROMPT DEFAULT -> answer
  local answer
  if [ "$YES" = 1 ]; then printf '%s\n' "$2"; return; fi
  if [ -n "$2" ]; then read -r -p "$1 [$2]: " answer </dev/tty; else read -r -p "$1: " answer </dev/tty; fi
  printf '%s\n' "${answer:-$2}"
}

ask_secret() { # PROMPT -> answer (hidden); empty when skipped
  local answer
  [ "$YES" = 1 ] && return 0
  read -r -s -p "$1: " answer </dev/tty
  echo >&2
  printf '%s\n' "$answer"
}

# ---- collect -----------------------------------------------------------------------------------
[ -f "$ENV_FILE" ] || cp .env.example "$ENV_FILE"
chmod 600 "$ENV_FILE"
mkdir -p "$CONFIG_DIR"
chmod 700 "$CONFIG_DIR"

CURRENT_MODEL=$(config_get model)
[ -n "$CURRENT_MODEL" ] || CURRENT_MODEL=$(env_get CIRCLE_MODEL)
[ -n "$CURRENT_MODEL" ] || CURRENT_MODEL=openai/gpt-6-luna

[ "$YES" = 0 ] && { echo "Circle 部署配置（直接回车使用 [方括号] 里的值）"; echo; }

CUSTOM=0
if [ -z "$MODEL" ]; then
  if [ "$YES" = 1 ]; then
    MODEL=$CURRENT_MODEL
  else
    current_provider=$(provider_of "$CURRENT_MODEL")
    echo "模型供应商："
    i=0 default_choice=1
    while IFS='|' read -r route label _ suggested; do
      i=$((i + 1))
      [ "$route" = "$current_provider" ] && default_choice=$i
      printf '  %2d) %s  （例如 %s）\n' "$i" "$label" "$suggested"
    done <<<"$PROVIDERS"
    custom_choice=$((i + 1)) other_choice=$((i + 2))
    printf '  %2d) 自定义端点（Ollama、vLLM、LM Studio、硅基流动、通义、豆包、代理…）\n' "$custom_choice"
    printf '  %2d) 其他（手动输入 provider/model）\n' "$other_choice"
    choice=$(ask "选择" "$default_choice")
    if [ "$choice" = "$other_choice" ]; then
      MODEL=$(ask "模型（provider/model）" "$CURRENT_MODEL")
    elif [ "$choice" = "$custom_choice" ]; then
      CUSTOM=1
      endpoint=$(ask "端点 id（小写字母、数字和 -）" "local")
      MODEL="$endpoint/$(ask "模型 id" "")"
    else
      route=$(printf '%s\n' "$PROVIDERS" | sed -n "${choice}p" | cut -d'|' -f1)
      [ -n "$route" ] || { echo "没有选项 $choice" >&2; exit 2; }
      suggested=$(provider_field "$route" 4)
      [ "$route" = "$current_provider" ] && suggested=${CURRENT_MODEL#*/}
      MODEL="$route/$(ask "模型 id" "$suggested")"
    fi
  fi
fi
[ -n "$BASE_URL" ] && CUSTOM=1
case "$MODEL" in */) echo "模型 id 不能为空" >&2; exit 2 ;; esac
PROVIDER=$(provider_of "$MODEL")
case "$MODEL" in */*) ;; *) MODEL="$PROVIDER/$MODEL" ;; esac
MODEL_ID=${MODEL#*/}

if [ "$CUSTOM" = 1 ]; then
  printf '%s' "$PROVIDER" | grep -Eq '^[a-z][a-z0-9-]{0,31}$' || { echo "端点 id 只能用小写字母、数字和 -，以字母开头: $PROVIDER" >&2; exit 2; }
  provider_field "$PROVIDER" 2 | grep -q . && { echo "$PROVIDER 是内置供应商，自定义端点换个 id" >&2; exit 2; }
  BASE_URL=${BASE_URL:-$(ask "端点地址（容器里访问本机用 host.docker.internal）" "")}
  [ -n "$BASE_URL" ] || { echo "自定义端点需要地址（--base-url）" >&2; exit 2; }
  API=${API:-$(ask "协议 openai-completions / openai-responses / anthropic-messages" "openai-completions")}
  MODELS=${MODELS:-$(ask "端点提供的模型（逗号分隔）" "$MODEL_ID")}
  KEY_NAME=$(custom_key_name "$PROVIDER")
else
  KEY_NAME=$(provider_field "$PROVIDER" 3)
  [ "$PROVIDER" = deepseek-official ] && KEY_NAME=DEEPSEEK_API_KEY
  [ -n "$KEY_NAME" ] || KEY_NAME="$(printf '%s' "$PROVIDER" | tr 'a-z-' 'A-Z_')_API_KEY"
fi

if [ "$KEY_SET" = 0 ]; then
  if [ "$CUSTOM" = 1 ]; then
    KEY=$(ask_secret "API key（没有就直接回车）")
  else
    KEY=$(ask_secret "${KEY_NAME}（输入时不显示；已经设置过就直接回车）")
  fi
fi

current_reasoning=$(config_get reasoning)
REASONING=${REASONING:-$(ask "推理强度 off/minimal/low/medium/high/xhigh/max（default=由模型决定）" "${current_reasoning:-default}")}
case "$REASONING" in
  default | off | minimal | low | medium | high | xhigh | max) ;;
  *) echo "推理强度不认识: $REASONING" >&2; exit 2 ;;
esac

current_port=$(env_get GATEWAY_PORT)
PORT=${PORT:-$(ask "网关端口（本机 127.0.0.1）" "${current_port:-8080}")}
current_tz=$(env_get TZ)
TZ_VALUE=${TZ_VALUE:-$(ask "时区" "${current_tz:-Asia/Singapore}")}
current_image=$(env_get CIRCLE_AGENT_IMAGE)
IMAGE=${IMAGE:-${current_image:-circle-agent:dev}}

# ---- credentials: the new key, keys not yet imported, keys from an older .env ------------------
CRED_LINES=''
add_cred() { # NAME VALUE: later entries win
  CRED_LINES=$(printf '%s\n' "$CRED_LINES" | grep -v "^\"$1\":" || true)
  CRED_LINES=$(printf '%s\n%s: %s' "$CRED_LINES" "$(json_str "$1")" "$(json_str "$2")" | sed '/^$/d')
}
while IFS= read -r line; do
  [ -n "$line" ] && CRED_LINES=$(printf '%s\n%s' "$CRED_LINES" "$line" | sed '/^$/d')
done < <(config_credentials)
MOVED=''
for name in $KNOWN_KEYS; do
  value=$(env_get "$name")
  if [ -n "$value" ]; then
    add_cred "$name" "$value"
    MOVED="$MOVED $name"
  fi
done
[ -n "$KEY" ] && add_cred "$KEY_NAME" "$KEY"

# ---- write -------------------------------------------------------------------------------------
{
  printf '{\n'
  printf '  "model": %s,\n' "$(json_str "$MODEL")"
  if [ "$REASONING" = default ]; then printf '  "reasoning": null'; else printf '  "reasoning": %s' "$(json_str "$REASONING")"; fi
  if [ "$CUSTOM" = 1 ]; then
    models_json=$(printf '%s' "$MODELS" | tr ',' '\n' | sed 's/^ *//; s/ *$//' | sed '/^$/d' | while IFS= read -r m || [ -n "$m" ]; do json_str "$m"; printf ', '; done | sed 's/, $//')
    requires_key=false
    [ -n "$KEY" ] && requires_key=true
    printf ',\n  "providers": {\n    %s: {\n' "$(json_str "$PROVIDER")"
    printf '      "name": %s,\n      "api": %s,\n      "baseURL": %s,\n' "$(json_str "$PROVIDER")" "$(json_str "$API")" "$(json_str "$BASE_URL")"
    printf '      "models": [%s],\n      "requiresKey": %s\n    }\n  }' "$models_json" "$requires_key"
  fi
  if [ -n "$CRED_LINES" ]; then
    printf ',\n  "credentials": {\n'
    printf '%s\n' "$CRED_LINES" | sed 's/^/    /' | sed '$!s/$/,/'
    printf '  }'
  fi
  printf '\n}\n'
} >"$CONFIG_FILE.tmp"
chmod 600 "$CONFIG_FILE.tmp"
mv "$CONFIG_FILE.tmp" "$CONFIG_FILE"

for name in $MOVED; do env_drop "$name" "moved to config/config.json"; done
env_drop CIRCLE_MODEL "now in config/config.json"
env_set GATEWAY_PORT "$PORT"
env_set TZ "$TZ_VALUE"
[ "$IMAGE" != circle-agent:dev ] && env_set CIRCLE_AGENT_IMAGE "$IMAGE"

echo
echo "已写入 ${CONFIG_FILE}："
echo "  模型      $MODEL"
echo "  推理强度  $REASONING"
[ "$CUSTOM" = 1 ] && echo "  端点      $BASE_URL ($API)，模型 $MODELS"
[ -n "$CRED_LINES" ] && echo "  key       $(printf '%s\n' "$CRED_LINES" | sed 's/^"\([^"]*\)".*/\1/' | tr '\n' ' ')（网关导入后会从文件里删掉）"
[ -n "$MOVED" ] && echo "  从 .env 搬过来的 key:${MOVED}（.env 里已注释掉）"
echo "已写入 ${ENV_FILE}：端口 127.0.0.1:${PORT}，时区 ${TZ_VALUE}"
if [ -n "$(env_get CIRCLE_AGENT_TOKEN)" ]; then
  echo "注意：.env 里有 CIRCLE_AGENT_TOKEN，它会顶替网关生成的 agent 凭证导致 401。自部署时请删掉这一行。" >&2
fi

[ "$START" = 1 ] || { echo "（--no-start：没有启动。启动用 docker compose up -d，已在运行时再 docker compose restart gateway）"; exit 0; }

# ---- start -------------------------------------------------------------------------------------
if ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
  if [ "$IMAGE" = circle-agent:dev ] && [ -d "$AGENT_REPO" ] && [ -d ../circle-plugins ]; then
    echo "没有找到 agent 镜像 ${IMAGE}，从 $AGENT_REPO 构建…"
    docker build --build-context circle-plugins=../circle-plugins -t "$IMAGE" "$AGENT_REPO"
  else
    echo "没有找到 agent 镜像 ${IMAGE}。请先在 circle-agent 里运行 pnpm image，或用 --image 指定。" >&2
    exit 1
  fi
fi

echo
was_running=$(docker compose ps --status running --services 2>/dev/null | grep -x gateway || true)
# compose prefers the shell's variables over .env; pass what was just written.
GATEWAY_PORT=$PORT TZ=$TZ_VALUE CIRCLE_AGENT_IMAGE=$IMAGE docker compose up -d --build
# The gateway reads config.json when it starts; a running one has to start again to see the new file.
[ -n "$was_running" ] && docker compose restart gateway
echo
echo "已启动。之后改模型、填 key：客户端 设置 → 模型。"
echo "首次启动的设置码：docker compose logs gateway | grep -i 'setup code'"
echo "再生成一个：docker compose exec gateway circle-gateway setup-code"
