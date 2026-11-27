# Codex task 10: English / 中文 language toggle for the dashboard (engine/web)

## Goal
The dashboard in `engine/web/` is Chinese-only. The hackathon demo video and the judges are international, so add a language toggle:
- English and Chinese, switchable at any time from a small button in the page header (label `中文` while English is shown, `EN` while Chinese is shown).
- Default: the value saved in `localStorage` key `hsk-lang` if present; otherwise English, unless `navigator.language` starts with `zh`, in which case Chinese.
- Switching updates every visible string immediately without a page reload, sets `document.documentElement.lang` (`en` / `zh-CN`) and saves the choice.

Do not change behaviour, layout, API calls or data. This is a string-only change plus the toggle.

## Context
- The dashboard is served by the local engine (`node src/runner/run.ts --mode shadow`, then `http://127.0.0.1:8787/`). It uses plain ES modules, no build step, no npm packages in the browser.
- Files: `engine/web/index.html`, `app.js`, `lib.js`, `chat.js`, `execution.js`, `owner.js`, `executor-abi.js`, `styles.css`.
  - `owner.js` was changed today: it gained a deposit form ("存入代币"). Keep that logic exactly as it is.
- Read `E:\HSK\README.md` (English) for the product's terminology before writing English strings.

## What to build
1. Add `engine/web/i18n.js`, exporting:
   - `t(key, params)`: returns the string for the current language, with `{name}` placeholders filled from `params`;
   - `setLanguage(lang)`, `getLanguage()`;
   - `onLanguageChange(callback)`;
   - `applyStaticText(root = document)`: fills elements marked with `data-i18n` (text), `data-i18n-placeholder`, `data-i18n-title` and `data-i18n-aria-label`.
   - It holds one dictionary per language, with identical key sets.
2. In `index.html`, mark every static Chinese string with these attributes. Chinese stays the text in the HTML source, so the page still reads correctly before the script runs.
3. In the JS modules, replace user-visible Chinese literals with `t(...)` calls. Re-render dynamic content on language change. Re-rendering from the last data the module already holds is fine; do not refetch more often than today.
   - Strings that come from the server (API error messages, AI chat replies, order `summary` text, decision `reasonText`) are not translated. Show them as they are.
4. Numbers, units, addresses, hashes and timestamps stay exactly as they are formatted today.

## English style and glossary
Use short, plain product English. Keep these terms consistent with the README:

| 中文 | English |
|---|---|
| 智能执行单 | Smart order |
| 止损单 | Stop-loss |
| 定投 | Smart DCA |
| 自动价差 | Auto-gap mode |
| 边际 | Edge |
| 参考价 / 交易所价格 | Exchange reference |
| 池价 | Pool price |
| 偏离 / 价差 | Gap |
| 成交记分牌 | Fill scoreboard |
| 模拟 / 影子模式 | Simulated / Shadow mode (live data, simulated fills) |
| 主网成交 / 测试网成交 / 本地分叉成交 | Mainnet fill / Testnet fill / Fork fill |
| 对话 | Chat |
| 起草的订单 | Drafted order |
| 确认 | Confirm |
| 所有者面板 | Owner panel |
| 暂停交易 / 恢复交易 | Pause trading / Resume trading |
| 存入代币 / 提取代币 | Deposit / Withdraw |
| 每日限额 | Daily limits |
| 池配置 | Pool settings |
| 继续到 MetaMask | Continue in MetaMask |
| AI 只能起草，确认必须由你点击 | The AI can only draft orders. You confirm each one yourself. |

## Hard constraints
- **File ownership.** You may modify `engine/web/**` and the web tests `engine/test/api/lib.test.ts` and `engine/test/api/owner-lib.test.ts`, and add `engine/test/api/i18n.test.ts`. You may add one line to `engine/README.md` about the toggle. Do not touch anything else, in particular `engine/src/**`, `package.json` and other tests.
- `lib.js` helpers throw Chinese error messages that can reach the page (for example from `parseTokenAmount`). Translate them through `t` as well. Update the two web test files if their assertions change; do not weaken what they check.
- Zero dependencies, no build step. The page must keep working when served by `engine/src/api/server.ts` (it serves `engine/web/*` with ES module MIME types).
- Keep all existing safety behaviour, in particular:
  - the seed-phrase warning in the chat panel;
  - the owner panel's review dialog and wallet checks.
- The Codex sandbox has no network. Do not try to fetch anything.

## Verification (must pass before you finish)
- `cd E:\HSK\engine` then `node --test "test/**/*.test.ts"`. 198 tests passed before your change; all must still pass, plus your new ones.
- `node --check` on every `engine/web/*.js` file.
- New `engine/test/api/i18n.test.ts`:
  - both dictionaries have exactly the same keys;
  - every `data-i18n*` key used in `index.html` exists;
  - every `t('…')` key used in `engine/web/*.js` exists (a regex scan is fine);
  - placeholders are filled.

Do not stop to ask questions. When something is ambiguous, choose the simplest option that keeps behaviour unchanged and note it in your final summary. Finish with a list of changed files and anything you could not translate.
