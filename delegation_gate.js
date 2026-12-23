/**
 * DSH 宿主插件：免费豆包分工守门（free-worker gate）
 * 纯 ESM / 无第三方依赖 / 无 I/O / 无 console。
 * 职责：观察会话事件，在主模型长时间未调用免费豆包工具时给出提醒，
 * 并在轮次结束时记录"整轮未用免费工具"的审计事实。
 */

/** 免费豆包工具名白名单（冻结，避免调用方误改）。 */
export const FREE_TOOL_NAMES = Object.freeze([
  'doubao_chat',
  'doubao_vision',
  'doubao_image',
  'doubao_video',
  'doubao_free_cli', // main-agent QA: synthetic event for a successful wb.py worker ask --provider doubao-free call
  'doubao_frontdoor', // v0.4.0: successful automatic first-look call made by the host before main-model inference
  'doubao_desktop_frontdoor', // v0.6.0: productive local computer work delivered by signed-in Doubao Work desktop agent
  'doubao_desktop_chat', // explicit manual desktop worker calls count too
  'deepseek_web_frontdoor', // v0.5.0: productive T1 plain-text work delivered by logged-in DeepSeek web frontdoor
  'deepseek_web_chat', // explicit manual T1 calls count too
]);

// Main-agent QA: only productive model work counts. Status/quota/login helpers do not count as delegation.

/** 阈值常量，集中声明便于审阅与调整。 */
const FIRST_REMIND_AT_MANUAL_CALLS = 3; // 本轮首次提醒所需的主模型调用次数
const REMIND_STEP_MANUAL_CALLS = 6; // 之后每多出这么多次再提醒一次
const MAX_REMIND_PER_TURN = 3; // 每轮最多提醒次数
const AUDIT_MIN_MANUAL_CALLS = 2; // 轮次结束审计的最低主模型调用次数

/** 安全取数：任何非法/缺失值都归零，保证状态可 JSON 序列化且不产 NaN。 */
const num = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : 0);

/** 生成一次"无变化"的结果对象。 */
const noopResult = () => ({ changed: false, remind: false, finalize: false });

/**
 * 判断工具名是否属于免费豆包工具。
 * @param {unknown} name 工具名
 * @returns {boolean} 命中白名单或 doubao_ / doubao- 前缀时为 true；null / 非字符串为 false
 */
export function isFreeWorkerTool(name) {
  if (typeof name !== 'string' || name.length === 0) return false;
  return FREE_TOOL_NAMES.includes(name);
}

/**
 * 创建守门状态。字段全部为原始值 / 普通对象，可直接 JSON.stringify。
 * @param {string} sessionId 会话标识
 * @returns {object} 新状态对象
 */
export function createGate(sessionId) {
  return {
    sessionId: typeof sessionId === 'string' ? sessionId : null,
    turnSerial: 0, // 轮次序号，turn/start 时自增
    started: false, // 当前是否处于已开始的轮次中
    freeCalls: 0, // 本轮免费豆包工具调用数
    manualCalls: 0, // 本轮主模型工具调用数
    totalToolCalls: 0, // 累计工具调用总数
    remindCount: 0, // 本轮已提醒次数（每轮重置，上限 3）
    lastRemindAtManualCalls: 0, // 上次提醒时本轮的主模型调用数快照
    turnEndedWithoutFree: 0, // 累计"整轮未用免费工具"的轮次数
    totalFreeCalls: 0, // 累计免费豆包工具调用数
    totalManualCalls: 0, // 累计主模型工具调用数
    totalTurns: 0, // 累计开始的轮次数
    auditedTurns: 0, // 累计被审计记录的违规轮次数
    lastViolation: null, // 最近一次违规快照 { turnSerial, manualCalls }
  };
}

/**
 * 观察并处理单个会话事件；会就地更新传入的 state。
 * @param {object} state createGate 产出的状态（或其 JSON 反序列化结果）
 * @param {{type?: string, data?: {name?: string}}} event 事件
 * @returns {{changed: boolean, remind: boolean, finalize: boolean}}
 */
export function observeGateEvent(state, event) {
  if (!state || typeof state !== 'object') return noopResult();
  if (!event || typeof event !== 'object') return noopResult();

  const result = noopResult();
  const data = event.data && typeof event.data === 'object' ? event.data : {};

  switch (event.type) {
    case 'turn/start': {
      // 新轮次：轮次计数清零，累计字段保留并兼容历史状态缺字段的情况。
      state.turnSerial = num(state.turnSerial) + 1;
      state.totalTurns = num(state.totalTurns) + 1;
      state.totalFreeCalls = num(state.totalFreeCalls);
      state.totalManualCalls = num(state.totalManualCalls);
      state.totalToolCalls = num(state.totalToolCalls);
      state.auditedTurns = num(state.auditedTurns);
      state.turnEndedWithoutFree = num(state.turnEndedWithoutFree);
      state.started = true;
      state.freeCalls = 0;
      state.manualCalls = 0;
      state.remindCount = 0;
      state.lastRemindAtManualCalls = 0;
      result.changed = true;
      return result;
    }

    case 'tool/call': {
      // Main-agent QA: installed mid-turn -> only events after the next real turn/start are attributed.
      if (state.started !== true) return result;
      state.totalToolCalls = num(state.totalToolCalls) + 1;
      state.freeCalls = num(state.freeCalls);
      state.manualCalls = num(state.manualCalls);
      state.totalFreeCalls = num(state.totalFreeCalls);
      state.totalManualCalls = num(state.totalManualCalls);
      state.remindCount = num(state.remindCount);
      state.lastRemindAtManualCalls = num(state.lastRemindAtManualCalls);

      if (isFreeWorkerTool(data.name)) {
        state.freeCalls += 1;
        state.totalFreeCalls += 1;
      } else {
        state.manualCalls += 1;
        state.totalManualCalls += 1;
      }
      result.changed = true;

      // 仅在 tool/call 之后判断提醒；本轮一旦调用过免费工具就永不再提醒。
      if (state.freeCalls === 0 && state.remindCount < MAX_REMIND_PER_TURN) {
        const isFirstDue =
          state.remindCount === 0 && state.manualCalls >= FIRST_REMIND_AT_MANUAL_CALLS;
        const isLaterDue =
          state.remindCount > 0 &&
          state.manualCalls - state.lastRemindAtManualCalls >= REMIND_STEP_MANUAL_CALLS;
        if (isFirstDue || isLaterDue) {
          state.remindCount += 1;
          state.lastRemindAtManualCalls = state.manualCalls;
          result.remind = true;
        }
      }
      return result;
    }

    case 'turn/end': {
      result.finalize = true;
      // 未 start 或重复 end 都不再计数，保证每轮最多审计一次。
      if (state.started === true) {
        const manualCalls = num(state.manualCalls);
        const freeCalls = num(state.freeCalls);
        if (freeCalls === 0 && manualCalls >= AUDIT_MIN_MANUAL_CALLS) {
          state.auditedTurns = num(state.auditedTurns) + 1;
          state.turnEndedWithoutFree = num(state.turnEndedWithoutFree) + 1;
          state.lastViolation = {
            turnSerial: num(state.turnSerial),
            manualCalls,
          };
        }
        state.started = false;
        result.changed = true;
      }
      return result;
    }

    default:
      // 其它事件统一不处理。
      return result;
  }
}

/**
 * 生成紧凑的提醒文案（同一条文案可复用，长度不随次数增长）。
 * @param {object} state 守门状态（只读）
 * @param {string} language 'zh'（默认）或 'en'
 * @returns {string} 提醒文本
 */
export function gateReminder(state, language = 'zh') {
  const manualCalls = num(state && state.manualCalls);
  const lang = language === 'en' ? 'en' : 'zh';

  if (lang === 'en') {
    return `[Division of labor] No free Doubao tool has been called this turn, while the main model has made ${manualCalls} tool calls in a row. Hand verifiable substantive work to Doubao first (e.g. doubao_chat / doubao_vision, or wb.py worker ask --provider doubao-free); the main model keeps task decomposition and result acceptance.`;
  }

  return `【分工提醒】本轮尚未调用任何免费豆包工具，主模型已连续进行 ${manualCalls} 次工具调用。可文本验收的实质工作请先交给豆包执行（如 doubao_chat / doubao_vision，或 wb.py worker ask --provider doubao-free），主模型专注任务拆解与结果验收。`;
}

/**
 * 输出可序列化的审计摘要（只读，缺省值为 0 / null）。
 * @param {object} state 守门状态
 * @returns {object} 摘要对象
 */
export function gateSummary(state) {
  const s = state && typeof state === 'object' ? state : {};
  const violation = s.lastViolation && typeof s.lastViolation === 'object' ? s.lastViolation : null;

  return {
    sessionId: typeof s.sessionId === 'string' ? s.sessionId : null,
    turnSerial: num(s.turnSerial),
    freeCalls: num(s.freeCalls),
    manualCalls: num(s.manualCalls),
    totalFreeCalls: num(s.totalFreeCalls),
    totalManualCalls: num(s.totalManualCalls),
    totalTurns: num(s.totalTurns),
    auditedTurns: num(s.auditedTurns),
    turnEndedWithoutFree: num(s.turnEndedWithoutFree),
    remindCount: num(s.remindCount),
    lastViolation: violation
      ? { turnSerial: num(violation.turnSerial), manualCalls: num(violation.manualCalls) }
      : null,
  };
}
