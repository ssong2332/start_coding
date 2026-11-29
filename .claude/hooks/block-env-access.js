#!/usr/bin/env node
// PreToolUse 가드 (Read/Edit/Write/NotebookEdit/Grep, Bash·PowerShell, Codex apply_patch):
// 실제 .env 파일(.env.local 등 변형 포함)의 읽기·수정·출력·덮어쓰기를 차단한다.
// AGENTS.md "시크릿 관리" 절을 강제한다: 추적·공유는 .env.example만.
//
// Claude Code와 Codex가 같은 payload 스키마(tool_name/tool_input)와 같은 차단
// 규약(exit 2)을 쓰므로 이 스크립트 한 벌이 두 도구를 모두 담당한다.
// 단 Codex의 apply_patch 는 파일 경로가 아니라 패치 본문을 tool_input.command 에
// 담으므로 별도 분기에서 대상 경로를 파싱한다.
//
// 셸(Bash·PowerShell) 문자열 매칭은 최선 노력 계층이지 보안 경계가 아니다 — 우발적·습관적
// 위반을 잡는 용도이며, 의도적 우회는 막지 못한다(.claude/hooks/README.md).
const { readHookInput } = require("./lib/read-hook-input");
// 판정 규칙은 안티그래비티 가드와 공유한다 (lib/env-rules.js). 모듈이 없으면 예외로 죽어 exit 1(=허용)이 되므로
// .env 보호가 조용히 사라지지 않게 안전 쪽으로 대체한다 — .env 이름이 들어간 경로·명령은 모두 막는다(오탐 허용).
let isEnvPath, commandTouchesEnv;
try {
  ({ isEnvPath, commandTouchesEnv } = require("./lib/env-rules"));
} catch {
  isEnvPath = (p) => typeof p === "string" && /(^|[\\/])\.env(?!\.example$)/i.test(p);
  commandTouchesEnv = (c) => typeof c === "string" && /\.env(?!\.example\b)/i.test(c);
}

// Grep의 glob은 ripgrep --glob으로 넘어가고, --glob은 .gitignore·숨김 파일 규칙보다 우선한다 —
// "*", "*env*", ".en?"처럼 .env라는 글자가 없어도 .env를 고르는 glob이 있다 (보안 스캔 F3, 2026-11-29).
// glob 문법을 읽어 .env를 찾는 대신, glob이 흔한 .env 파일 이름을 고르는지 직접 대 본다.
// shortcut: 아래 목록 밖의 이름(.env.qa 등)을 *.qa처럼 확장자만으로 고르면 놓친다 — 그런 이름을 쓰는 프로젝트면 목록에 추가.
const ENV_NAMES = [
  ".env", ".env.local", ".env.dev", ".env.development", ".env.development.local", ".env.prod",
  ".env.production", ".env.production.local", ".env.test", ".env.test.local", ".env.staging",
];
// ripgrep glob → 정규식: * ? [..] 는 / 를 넘지 않고 ** 는 넘는다, {a,b} 대안, 점 파일도 고른다, 대소문자 무시(NTFS)
function globToRegex(glob) {
  let re = "";
  let depth = 0;
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*" && glob[i + 1] === "*") {
      re += ".*";
      i += glob[i + 2] === "/" ? 2 : 1;
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else if (c === "[" && glob.indexOf("]", i + 2) > 0) {
      const j = glob.indexOf("]", i + 2);
      const cls = glob.slice(i + 1, j).replace(/\\/g, "\\\\");
      re += "[" + (cls[0] === "!" ? "^" + cls.slice(1) : cls) + "]";
      i = j;
    } else if (c === "{") (depth++, (re += "(?:"));
    else if (c === "}" && depth) (depth--, (re += ")"));
    else if (c === "," && depth) re += "|";
    else re += c.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  }
  try {
    return new RegExp("^" + re + "$", "i");
  } catch {
    return null;
  }
}
// 괄호 밖의 공백·쉼표로 쪼갠다 — Grep 도구가 한 문자열의 여러 패턴을 나눠 넘기는지 확인하지 못해 안전 쪽으로 본다 (6affa96 리뷰 권고 #2)
function splitPatterns(glob) {
  const parts = [];
  let cur = "";
  let depth = 0;
  for (const c of glob) {
    if (c === "{" || c === "[") depth++;
    else if ((c === "}" || c === "]") && depth) depth--;
    if (!depth && (c === "," || /\s/.test(c))) {
      if (cur) parts.push(cur);
      cur = "";
    } else cur += c;
  }
  if (cur) parts.push(cur);
  return parts;
}
// 디렉터리 부분은 실제 디렉터리 이름과 맞을 수 있으니(apps/web/.env.local) 마지막 조각만 .env 이름에 대 본다 (6affa96 리뷰 치명 #1)
function patternCanPickEnv(pat) {
  if (pat.startsWith("!")) return false; // 제외 패턴은 아무것도 더 고르지 않는다
  if (/\{[^}]*\//.test(pat)) return true; // 중괄호 안의 / 는 조각을 나눌 수 없다 — 안전 쪽(차단)
  const last = pat.slice(pat.lastIndexOf("/") + 1);
  if (last === "" || last === "**") return true; // 디렉터리 지정·그 아래 전부
  const re = globToRegex(last);
  if (!re) return true; // 해석 못 하는 glob은 안전 쪽(차단)
  return ENV_NAMES.some((n) => re.test(n));
}
function globCanPickEnv(glob) {
  if (typeof glob !== "string" || !glob) return false;
  if (/\.env(?!\.example\b)/i.test(glob)) return true;
  // Windows 구분자 — glob 이스케이프 \ 는 쓰지 않는다고 본다
  return splitPatterns(glob.replace(/\\/g, "/")).some(patternCanPickEnv);
}

readHookInput((payload) => {
  const toolName = payload?.tool_name;
  const ti = payload?.tool_input || {};

  const block = (what) => {
    console.error(
      `차단: ${what} — AGENTS.md "시크릿 관리": 실제 .env(변형 포함)는 에이전트가 읽거나 노출하지 않는다. 추적·공유는 .env.example만. .env 관리는 사용자에게 요청할 것.`
    );
    process.exit(2);
  };

  if (["Read", "Edit", "Write", "NotebookEdit"].includes(toolName)) {
    // NotebookEdit는 notebook_path를 쓴다
    for (const p of [ti.file_path, ti.notebook_path]) if (isEnvPath(p)) block(`${toolName} "${p}"`);
    process.exit(0);
  }

  // Codex apply_patch: "*** Add/Update/Delete File: <경로>" / "*** Move to: <경로>"
  if (toolName === "apply_patch") {
    const patch = typeof ti.command === "string" ? ti.command : typeof ti.patch === "string" ? ti.patch : "";
    for (const m of patch.matchAll(/^\*\*\*\s+(?:Add|Update|Delete)\s+File:\s*(.+?)\s*$/gm)) {
      if (isEnvPath(m[1])) block(`apply_patch 대상 "${m[1]}"`);
    }
    for (const m of patch.matchAll(/^\*\*\*\s+Move\s+to:\s*(.+?)\s*$/gm)) {
      if (isEnvPath(m[1])) block(`apply_patch 이동 대상 "${m[1]}"`);
    }
    process.exit(0);
  }

  if (toolName === "Grep") {
    if (isEnvPath(ti.path) || globCanPickEnv(ti.glob)) block(`Grep (path/glob이 .env를 고를 수 있음 — glob은 *.js처럼 확장자로 좁힐 것)`);
    process.exit(0);
  }

  // PowerShell 도구도 같은 셸 명령 문자열을 받는다 (2026-11-18 PowerShell 배선)
  if (toolName === "Bash" || toolName === "PowerShell") {
    const command = ti.command;
    if (commandTouchesEnv(command)) block(`.env를 읽거나 덮어쓰는 명령: ${command}`);
  }

  process.exit(0);
});
