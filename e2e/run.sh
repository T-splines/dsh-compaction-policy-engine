#!/usr/bin/env bash
# 端到端验证：**真的启动一个 dsh**，加载本插件，让压缩门槛真的被跨过。
#
# 为什么需要这一层（2026-11-25）：
#   单元测试里引擎和 meter 都是假的，只能证明「策略解析对了」。但线上出过的事
#   故是另一类——策略没到引擎、引擎在错误的 fiber 上跑、补丁层被静默丢弃。
#   这些只有让真宿主跑起来、真的把上下文堆过门槛才看得见。
#
# 手法：假 provider 声明一个**很大的** contextWindow（200k），同时用绝对 token
# 数把门槛压到几轮对话就能超过（thresholdTokens）。这样不用真烧 token，也能在
# 十几秒内看到 `gate=wait` 翻成 `gate=FIRE`。
#
# 用法：
#   e2e/run.sh          # 全部场景
#   e2e/run.sh fired    # 单个场景
#   e2e/run.sh --list
#
# 前置：本机已装 dsh（PATH 或 DSH_BIN 指定），Node 22+。
set -u

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(dirname "$HERE")"
DSH_BIN="${DSH_BIN:-$(command -v dsh || echo "$HOME/.npm-global/lib/node_modules/@deepseek-ai/dsh/lib/bin.js")}"
# 默认测工作树源码；PLUGIN_SPEC='@magic6/dsh-compaction-policy-engine@0.5.8' 可测已发布版本。
PLUGIN_SPEC="${PLUGIN_SPEC:-$REPO}"

WORK="${E2E_WORK:-/tmp/dsh-compaction-e2e}"
export DSH_HOME="$WORK/home"
export FAKE_KEY=dummy
export DEEPSEEK_API_KEY=dummy
export LC_ALL=C
export DSH_COMPACT_DEBUG=1

PORT="${PORT:-8811}"
THRESHOLD_TOKENS="${THRESHOLD_TOKENS:-12000}"
RETAIN_TOKENS="${RETAIN_TOKENS:-1000}"

pass=0; fail=0; failed_names=()

section() { printf '\n\033[1m══ %s\033[0m\n' "$*"; }
ok()   { pass=$((pass+1)); printf '  \033[32m✓\033[0m %s\n' "$*"; }
bad()  { fail=$((fail+1)); failed_names+=("$*"); printf '  \033[31m✗\033[0m %s\n' "$*"; }

prepare() {
	rm -rf "$WORK"; mkdir -p "$WORK"
	( cd "$WORK" && "$DSH_BIN" --profile headless --dump-config >/dev/null 2>&1 || true )
	local prof="$DSH_HOME/profiles/headless"
	[ -d "$prof" ] || { echo "无法创建临时 profile: $prof" >&2; exit 1; }

	# 安装输出留底：失败时必须把 dsh 自己的话打出来。2026-11-28 之前这里把 stderr
	# 丢进 /dev/null，CI 上 node 22 跑着要求 node >=24.9 的 dsh，日志里只剩一行
	# "插件安装失败"，看不出原因。
	local install_log="$WORK/plugin-install.log"
	( cd "$prof" && "$DSH_BIN" plugin --profile headless add "$PLUGIN_SPEC" >"$install_log" 2>&1 ) \
		|| { echo "插件安装失败: $PLUGIN_SPEC" >&2; echo "--- dsh plugin add 输出 ---" >&2; cat "$install_log" >&2; exit 1; }

	cat > "$prof/cordis.patch.yml" <<YAML
# 压缩引擎端到端场景 profile（由 e2e/run.sh 生成，每次跑都覆盖）。
#
# 窗口开到 200k、门槛压到 ${THRESHOLD_TOKENS} 个绝对 token —— 这样几轮对话就能跨过
# 门槛，又不用真的喂 12k token 进去。用比例不行：比例会跟着窗口一起放大。
- id: llm-pi-ai
  name: '@deepseek-ai/dsh-llm-pi-ai'
  config:
    providers:
      fake:
        displayName: Fake
        apiKeyEnv: FAKE_KEY
        api: openai-completions
        baseURL: http://127.0.0.1:$PORT/v1
        models:
          - id: tiny
            name: tiny
            contextWindow: 200000
            input: [text]
- id: agent-default-model
  config:
    provider: fake
    model: tiny
# ctx.compaction 是单槽位：装了本引擎就必须关掉官方那个，否则同一步跑两个引擎，
# 门槛低的那个赢。
# ⚠ 这里**不写** '- id: compaction-control / disabled: false'（2026-11-26 移除）。
#
# 一度写着它，理由是「引擎出厂 disabled，e2e 得打开才能测」。代价是这套测试再也
# 测不出「bundle 的出厂状态到底能不能用」——而这正是线上出的事：
#
#   * bundle 出厂 'compaction-control: disabled: true'
#   * 'dsh-web-app' 把宿主平面的 'compaction-basic' 也设成 disabled
#   * 于是两个引擎都没跑，而这个 'disabled: false' 一直在替 bundle 打掩护
#
# 现在只覆盖 'config:'（门槛用绝对 token 数，为了让十几秒的对话能跨过去）。disabled
# 保持 bundle 出厂值不动 —— 插件必须靠自己就能接管，这正是被测的性质。
#
# 副作用是 fixture 依赖 bundle 主动 disable 掉 'compaction-basic'：两个引擎同时订阅
# 冒泡的 agent/pre-step 会取较低阈值，e2e 会因此看到提前触发。
- id: compaction-control
  config:
    default:
      thresholdTokens: $THRESHOLD_TOKENS
      retainTokens: $RETAIN_TOKENS
      summarizationModel: fake/tiny
- insert:
    - id: compaction-control-settings
      name: '@magic6/dsh-compaction-policy-engine'
      config:
        default:
          thresholdTokens: $THRESHOLD_TOKENS
          retainTokens: $RETAIN_TOKENS
YAML
}

start_server() {
	SCRIPT="$1" PORT="$PORT" LOG_REQUESTS=1 node "$HERE/fake-llm-server.mjs" > "$WORK/fake.log" 2>&1 &
	SERVER_PID=$!
	sleep 0.8
}
stop_server() {
	[ -n "${SERVER_PID:-}" ] && kill "$SERVER_PID" 2>/dev/null
	wait "${SERVER_PID:-}" 2>/dev/null
	SERVER_PID=""
}

# 造一个新的会话并返回 id
new_session() {
	( cd "$WORK" && "$DSH_BIN" --profile headless --json headless "开始" 2>/dev/null ) \
		| python3 -c '
import json, re, sys
for line in sys.stdin:
    m = re.search(r"(session-[0-9a-f-]{36})", line)
    if m:
        print(m.group(1))
        break
'
}

# 往会话里推一轮，输出那一轮的全部 stderr（含 [compact-debug] / [compaction] 行）
turn() {
	local sid="$1" text="$2"
	( cd "$WORK" && "$DSH_BIN" --profile headless --session-id "$sid" headless "$text" 2>&1 >/dev/null )
}

FILLER="$(python3 -c "print('填充文本。' * 1500)")"

# ── 场景 1：门槛被跨过 -> FIRED，且压缩后上下文真的变小 ──────────────────────
run_fired() {
	local name="门槛跨过 -> FIRED，且压缩后上下文确实变小"
	local problems=()

	# 主对话给长回答（否则摘要不会比被替换的内容短，引擎会正确拒绝）；
	# 摘要请求给短回答。脚本按请求顺序交替。
	start_server "ok-long,ok,ok-long,ok,ok-long,ok,ok-long,ok,ok-long,ok,ok-long,ok,ok-long,ok"
	local sid; sid="$(new_session)"
	[ -n "$sid" ] || { bad "$name"; printf '      拿不到 session id\n'; stop_server; return; }

	local saw_wait=0 saw_fire=0 fired_line="" measured_after=""
	# `engine up` 是每进程一行、无条件打到 stderr 的（引擎自己保证），所以只要我们的
	# 引擎挂上了，它在**任何**一轮的输出里都会出现。累积起来断言即可。
	local all_out="" out i
	for i in 1 2 3 4 5 6; do
		out="$(turn "$sid" "$FILLER")"
		all_out+="$out"
		grep -q 'gate=wait' <<<"$out" && saw_wait=1
		if grep -q 'gate=FIRE' <<<"$out"; then
			saw_fire=1
			fired_line="$(grep -o 'FIRED.*' <<<"$out" | head -1)"
			# 同一次运行的后续轮次要拿「压缩之后的 measured」
			continue
		fi
		if [ "$saw_fire" = "1" ] && [ -z "$measured_after" ]; then
			measured_after="$(grep -oE 'measured=[0-9]+' <<<"$out" | head -1 | cut -d= -f2)"
		fi
	done

	# ⚠ 这条断言是 2026-11-26 事故的直接产物，必须放在最前面。
	#
	# 上面所有判据（gate=wait -> gate=FIRE、thresholdTokens 相等、压缩后变小）
	# 官方 `compaction-basic` **自己也能满足**：它同样按窗口比例触发、同样把上下文
	# 压小。于是插件完全没接管时，这套 e2e 依然全绿 —— Win11 上就是这样：装完插件
	# 引擎行 `disabled: true`，官方引擎停了（dsh-web-app 停的），两边都没跑，会话
	# 一路涨到 158k 后被上游连拒四次，而本地测试一次都没红过。
	#
	# 判据只有一个不会说谎的东西：引擎自己启动时打印的那行 `engine up`，它带
	# `fiber=` 和 `source=`。没有这行 = 我们的引擎根本没挂载，后面的一切都没有意义。
	#
	# 同时必须确认官方引擎**不在**跑：两个引擎同时订阅冒泡的 `agent/pre-step` 时
	# 触发点取两者中较低的那个，表现为「装完插件后压缩异常地早」。
	grep -q 'compaction\] engine up:' <<<"${all_out:-}" \
		|| problems+=("我们的引擎从未启动（没有 engine up 行）—— 插件没有接管压缩")
	if grep -q 'compaction\] engine up:' <<<"${all_out:-}"; then
		grep -q 'engine up: fiber=.*source=' <<<"${all_out:-}" \
			|| problems+=("engine up 行里没有 fiber/source，无法判断是哪一层挂的")
	fi

	[ "$saw_wait" = "1" ] || problems+=("从没出现过 gate=wait —— 门槛跳变，测的不是压力触发")
	[ "$saw_fire" = "1" ] || problems+=("六轮都没跨过门槛，压缩没触发")
	if [ -n "$fired_line" ]; then
		grep -q "thresholdTokens=$THRESHOLD_TOKENS" <<<"$fired_line" \
			|| problems+=("FIRED 行里的 thresholdTokens 不是配置值: $fired_line")
		grep -q 'source=cordis.patch.yml' <<<"$fired_line" \
			|| problems+=("策略来源不是补丁层（说明配置没读到）: $fired_line")
	fi
	# 压缩的意义是把上下文变小；这条不成立说明压缩是空转
	if [ -n "$measured_after" ] && [ "$measured_after" -ge "$THRESHOLD_TOKENS" ]; then
		problems+=("压缩后 measured=$measured_after 仍在门槛之上（压缩没生效）")
	fi

	stop_server
	local verify_out
	if ! verify_out="$(node "$REPO/e2e/verify-sessions.mjs" --dsh-home "$DSH_HOME" --dsh-bin "$DSH_BIN" --min-sessions 1 --require-event compaction/summary 2>&1)"; then
		problems+=("冷读校验失败: $verify_out")
	fi
	if [ "${#problems[@]}" -eq 0 ]; then ok "$name"; else
		bad "$name"; local p; for p in "${problems[@]}"; do printf '      %s\n' "$p"; done
	fi
}

# ── 场景 2：操作者什么都没配 -> 引擎按 bundle 默认跑，并且说明它用的是哪一层 ──
#
# 2026-11-30 之前这条断言的是 stderr 出现 `NO THRESHOLD`：那时引擎的 composition 是 `{}`，
# companion 行的 config 只能靠轮询文件搬过来，场景 2 删掉 profile 里的行就等于"策略没到"。
# 现在配置经 companion 的活服务直达引擎，而 bundle 自己的 patch 永远会插入 companion
# （出厂 default 0.42/0.08），所以"什么都没配"的引擎看到的是**已声明**的出厂层——卡片显示
# 的也是 0.42/0.08，不存在"操作者以为生效了、实际没有"的不一致，NO THRESHOLD 不该报。
# 这条场景改为断言引擎**说明来源与数值**（source= + threshold=），静默才是罪；
# "策略完全没到引擎"（服务不可见、文件也没有）的 NO THRESHOLD 路径由单元测试覆盖
# （test/unstated-threshold.test.js）。
run_unstated() {
	local name="没有策略行 -> 引擎按 bundle 默认跑并说明来源与数值，不静默"
	local problems=()

	# 删掉 profile 里 compaction-control 的 config 块和 settings 那一整块 insert：
	# 操作者什么都没配，只剩 bundle 自带的出厂行。
	local prof="$DSH_HOME/profiles/headless"
	python3 - "$prof/cordis.patch.yml" <<'PY'
import re, sys
path = sys.argv[1]
text = open(path).read()
text = re.sub(r"(- id: compaction-control\n)  config:\n(?:    .*\n)+", r"\1", text)
text = re.sub(r"- insert:\n    - id: compaction-control-settings\n(?:      .*\n)+", "", text)
open(path, "w").write(text)
PY

	start_server "ok,ok,ok,ok"
	local sid; sid="$(new_session)"
	local out; out="$(turn "$sid" "hello")"
	stop_server

	# 引擎必须说明它采用的门槛和这一层的来源；只打一个裸数字等于没说。
	grep -qE '\[compaction\] engine up: .*threshold=0\.42 .*source=(companion|cordis\.patch\.yml)' <<<"$out" \
		|| problems+=("engine up 没有说明 threshold=0.42 与 source=（操作者无法分辨默认值与配置值）: $(grep -o 'engine up.*' <<<"$out" | head -1)")
	grep -qE '\[compact-debug\].*thresholdRatio=0\.42' <<<"$out" \
		|| problems+=("门限诊断里没有 thresholdRatio=0.42（看不到引擎实际采用的值）")

	if [ "${#problems[@]}" -eq 0 ]; then ok "$name"; else
		bad "$name"; local p; for p in "${problems[@]}"; do printf '      %s\n' "$p"; done
	fi
}

# ── 场景 3：主摘要模型 500 -> 自动回退备用虚拟模型并完成压缩 ─────────────────
run_fallback() {
	local name="主摘要模型 500 -> 自动回退备用虚拟模型并完成压缩"
	local problems=()
	local prof="$DSH_HOME/profiles/headless"
	local fail_port=$((PORT + 1))

	prepare
	python3 - "$prof/cordis.patch.yml" "$PORT" "$fail_port" <<'PY'
import sys
path, ok_port, fail_port = sys.argv[1], sys.argv[2], sys.argv[3]
text = open(path).read()
start = text.index("      fake:\n")
end = text.index("- id: agent-default-model\n")
fake_block = text[start:end]
fail_block = (
    fake_block.replace("      fake:\n", "      fake-fail:\n", 1)
    .replace("displayName: Fake", "displayName: Fake Fail")
    .replace(f":{ok_port}/", f":{fail_port}/")
    .replace("id: tiny", "id: broken")
    .replace("name: tiny", "name: broken")
)
text = text[:end] + fail_block + text[end:]
text = text.replace(
    "      summarizationModel: fake/tiny",
    "      summarizationModel: fake-fail/broken\n      summarizationFallback:\n        - fake/tiny",
)
retain_val = text.split("retainTokens: ")[1].splitlines()[0]
text = text.replace(
    f"          retainTokens: {retain_val}",
    f"          retainTokens: {retain_val}\n          summarizationModel: fake-fail/broken\n          summarizationFallback:\n            - fake/tiny",
)
open(path, "w").write(text)
PY

	start_server "ok-long,ok,ok-long,ok,ok-long,ok,ok-long,ok,ok-long,ok,ok-long,ok"
	SCRIPT="500" PORT="$fail_port" LOG_REQUESTS=1 node "$HERE/fake-llm-server.mjs" > "$WORK/fake-fail.log" 2>&1 &
	local fail_pid=$!
	sleep 0.5

	local sid; sid="$(new_session)"
	if [ -z "$sid" ]; then
		bad "$name"; printf '      拿不到 session id\n'
		kill "$fail_pid" 2>/dev/null; wait "$fail_pid" 2>/dev/null; stop_server; return
	fi

	local saw_fire=0 out i
	for i in 1 2 3 4 5 6; do
		out="$(turn "$sid" "$FILLER")"
		if grep -q 'FIRED' <<<"$out"; then
			saw_fire=1
			break
		fi
	done

	kill "$fail_pid" 2>/dev/null; wait "$fail_pid" 2>/dev/null
	stop_server

	[ "$saw_fire" = "1" ] || problems+=("主摘要模型 500 后未能通过回退链完成压缩（未见 FIRED）")
	grep -q 'action=500' "$WORK/fake-fail.log" 2>/dev/null \
		|| problems+=("主摘要模型 fake-fail/broken 从未被请求过")
	local verify_out
	if ! verify_out="$(node "$REPO/e2e/verify-sessions.mjs" --dsh-home "$DSH_HOME" --dsh-bin "$DSH_BIN" --min-sessions 1 --require-event compaction/summary 2>&1)"; then
		problems+=("冷读校验失败: $verify_out")
	fi

	if [ "${#problems[@]}" -eq 0 ]; then ok "$name"; else
		bad "$name"; local p; for p in "${problems[@]}"; do printf '      %s\n' "$p"; done
	fi
}

# ── 场景 4：补丁含行内空集合 [] / {}（P0-4 真实宿主回归） ───────────────────────
run_empty_yaml() {
	local name="补丁含行内空集合 [] / {} -> 引擎正常解析并应用策略（P0-4）"
	local problems=()
	local prof="$DSH_HOME/profiles/headless"

	prepare
	python3 - "$prof/cordis.patch.yml" <<'PY'
import sys
path = sys.argv[1]
text = open(path).read()
text = text.replace("thresholdTokens: 12000", "thresholdTokens: 15000")
text = text.replace(
    "      summarizationModel: fake/tiny",
    "      summarizationModel: fake/tiny\n      summarizationFallback: []\n    providers: {}\n    models: []",
)
open(path, "w").write(text)
PY

	start_server "ok,ok,ok,ok"
	local sid; sid="$(new_session)"
	local out; out="$(turn "$sid" "hello")"
	stop_server

	grep -q 'thresholdTokens=15000' <<<"$out" \
		|| problems+=("含 []/{} 的补丁未被正确解析，未见 thresholdTokens=15000")
	if grep -q 'ignoring invalid settings' <<<"$out"; then
		problems+=("引擎把合法的 []/{} 补丁误判为无效配置")
	fi

	if [ "${#problems[@]}" -eq 0 ]; then ok "$name"; else
		bad "$name"; local p; for p in "${problems[@]}"; do printf '      %s\n' "$p"; done
	fi
}

# ── 场景 5：供应商分层覆盖生效（P0-3 / 分层继承） ─────────────────────────────
run_provider_layer() {
	local name="供应商分层覆盖 -> 命中对应 provider 阈值而不回落全局"
	local problems=()
	local prof="$DSH_HOME/profiles/headless"

	prepare
	python3 - "$prof/cordis.patch.yml" <<'PY'
import sys
path = sys.argv[1]
text = open(path).read()
text = text.replace("thresholdTokens: 12000", "thresholdTokens: 50000")
text = text.replace(
    "      summarizationModel: fake/tiny",
    "      summarizationModel: fake/tiny\n    providers:\n      fake:\n        thresholdTokens: 18000\n        retainTokens: 3000",
)
open(path, "w").write(text)
PY

	start_server "ok,ok,ok,ok"
	local sid; sid="$(new_session)"
	local out; out="$(turn "$sid" "hello")"
	stop_server

	grep -q 'target=fake/tiny.*thresholdTokens=18000' <<<"$out" \
		|| problems+=("fake/tiny 未命中供应商层 thresholdTokens=18000")

	if [ "${#problems[@]}" -eq 0 ]; then ok "$name"; else
		bad "$name"; local p; for p in "${problems[@]}"; do printf '      %s\n' "$p"; done
	fi
}

SCENARIOS=(fired unstated fallback empty-yaml provider-layer)

main() {
	section "准备：独立 DSH_HOME + 临时 profile + 装插件"
	prepare
	echo "  DSH_HOME=$DSH_HOME"
	echo "  插件=$PLUGIN_SPEC"
	echo "  门槛=${THRESHOLD_TOKENS} tok / 保留 ${RETAIN_TOKENS} tok"

	section "场景"
	local only="${1:-}"
	if [ -z "$only" ] || [ "$only" = fired ]; then run_fired; fi
	if [ -z "$only" ] || [ "$only" = unstated ]; then run_unstated; fi
	if [ -z "$only" ] || [ "$only" = fallback ]; then run_fallback; fi
	if [ -z "$only" ] || [ "$only" = empty-yaml ]; then run_empty_yaml; fi
	if [ -z "$only" ] || [ "$only" = provider-layer ]; then run_provider_layer; fi

	section "冷读门禁（真实 V4 反序列化全量扫描）"
	local cold_out
	if cold_out="$(node "$REPO/e2e/verify-sessions.mjs" --dsh-home "$DSH_HOME" --dsh-bin "$DSH_BIN" --min-sessions 1 2>&1)"; then
		ok "全量会话冷读通过: $cold_out"
	else
		bad "全量会话冷读失败"
		printf '      %s\n' "$cold_out"
	fi

	printf '\n\033[1m结果：%d 通过，%d 失败\033[0m\n' "$pass" "$fail"
	if [ "$fail" -gt 0 ]; then printf '失败项：\n'; printf '  - %s\n' "${failed_names[@]}"; return 1; fi
	return 0
}

case "${1:-}" in
	--list) printf '%s\n' "${SCENARIOS[@]}"; exit 0 ;;
	-h|--help) sed -n '2,22p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
	*) main "${1:-}" ;;
esac
