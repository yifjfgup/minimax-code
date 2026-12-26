import { execFile } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import { isDesktopRadioQuestion } from '../../application/pending-questionnaire.js';
import type { TuiQuestionnaireReplyAnswer, TuiQuestionnaireRequest } from '../port.js';

interface DesktopChoice {
  requestId: string;
  stepId: string;
  question: string;
  labels: string[];
  index: number;
}

interface DesktopChoiceDependencies {
  pending(agentName: string, sessionId: string): Promise<TuiQuestionnaireRequest | undefined>;
  receipt(
    agentName: string,
    requestId: string,
  ): Promise<
    | {
        sessionId: string;
        status: string;
        dismissedAt?: number;
        answers?: readonly TuiQuestionnaireReplyAnswer[];
      }
    | undefined
  >;
  press?(choice: DesktopChoice): Promise<void>;
}

function closed(answered = false): Error {
  return Object.assign(new Error('The question was closed in MiniMax Desktop.'), {
    code: answered ? 'QUESTIONNAIRE_ALREADY_ANSWERED' : 'QUESTIONNAIRE_NOT_PENDING',
  });
}

/** Accept only a literal choice in an ordinary, single-step radio group. */
function radioChoice(
  request: TuiQuestionnaireRequest,
  answers: readonly TuiQuestionnaireReplyAnswer[],
): DesktopChoice {
  const step = request.steps[0];
  const options = step?.options ?? [];
  const labels = options.map((option) => option.label);
  const answer = answers[0];
  const index = options.findIndex((option) => option.id === answer?.selectedOptionIds?.[0]);
  if (
    !isDesktopRadioQuestion(request) ||
    (request.expiresAt !== undefined && request.expiresAt <= Date.now()) ||
    answers.length !== 1 ||
    answer.stepId !== step.id ||
    answer.selectedOther ||
    answer.otherText ||
    answer.skipped ||
    answer.selectedOptionIds?.length !== 1 ||
    index < 0
  ) {
    throw new Error('Use MiniMax Desktop for this type of answer.');
  }
  return { requestId: request.id, stepId: step.id, question: step.question, labels, index };
}

/**
 * Only the owning process can resolve a Desktop tool wait. Recheck the durable
 * request before pressing, then require the matching receipt. Never replay a
 * press, synthesize a chat message, or write to the shared database.
 */
export async function submitDesktopChoice(
  request: TuiQuestionnaireRequest,
  answers: readonly TuiQuestionnaireReplyAnswer[],
  deps: DesktopChoiceDependencies,
): Promise<boolean> {
  const choice = radioChoice(request, answers);
  const owner = request.requester;
  if (!owner?.agentName || !owner.sessionId || !owner.runId || !owner.toolCallId) {
    throw new Error('Cannot verify the original tool call. Answer in MiniMax Desktop.');
  }
  const { agentName, sessionId } = owner;
  const pending = await deps.pending(agentName, sessionId);
  if (!pending || pending.id !== request.id) throw closed();
  if (
    !isDeepStrictEqual(pending.requester, owner) ||
    // Events say 'single' while the process-local view uses the enum value 0.
    // Validate both forms before comparing the entire displayed step.
    !isDesktopRadioQuestion(pending) ||
    !isDeepStrictEqual(
      { ...pending.steps[0], selectionMode: request.steps[0].selectionMode },
      request.steps[0],
    ) ||
    pending.responseMode !== request.responseMode ||
    pending.purpose !== request.purpose ||
    pending.title !== request.title ||
    (pending.expiresAt !== undefined && pending.expiresAt <= Date.now())
  ) {
    throw new Error('The question changed. Check the current question in MiniMax Desktop.');
  }
  const read = async () => {
    const receipt = await deps.receipt(agentName, request.id);
    if (!receipt || receipt.sessionId !== sessionId) {
      throw new Error('Cannot verify who owns this question. Check MiniMax Desktop.');
    }
    return receipt;
  };
  const before = await read();
  if (before.status !== 'pending' || before.dismissedAt !== undefined) {
    throw closed(before.status === 'answered');
  }
  await (deps.press ?? pressRadio)(choice);
  for (let attempt = 0; attempt < 25; attempt++) {
    if (attempt) await new Promise<void>((resolve) => setTimeout(resolve, 100));
    const after = await read();
    if (after.status === 'answered') {
      const saved = after.answers?.[0];
      if (
        after.answers?.length !== 1 ||
        saved?.stepId !== choice.stepId ||
        saved.selectedOther ||
        saved.skipped ||
        saved.otherText ||
        saved.selectedOptionIds?.length !== 1 ||
        saved.selectedOptionIds[0] !== answers[0].selectedOptionIds?.[0]
      )
        throw closed(true);
      return true;
    }
    if (after.status !== 'pending' || after.dismissedAt !== undefined) throw closed();
  }
  throw new Error('No answer receipt yet. Check MiniMax Desktop before choosing again.');
}

function pressRadio(choice: DesktopChoice): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      '/usr/bin/osascript',
      ['-l', 'JavaScript', '-e', PRESS_RADIO],
      {
        timeout: 6000,
        maxBuffer: 1024,
        encoding: 'utf8',
      },
      (error, stdout) => {
        if (!error && stdout.trim() === 'pressed') return resolve();
        reject(
          new Error(
            stdout.trim() === 'untrusted'
              ? 'macOS Accessibility access is unavailable. Answer in MiniMax Desktop.'
              : 'Keep the matching question visible in MiniMax Desktop or answer it there.',
          ),
        );
      },
    );
    // A denied helper may exit before reading stdin. The exit callback owns the outcome.
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(JSON.stringify(choice));
  });
}

// Static JavaScript for Automation. All untrusted text is data on stdin. No global
// clicks, focus changes or keyboard simulation. Never press a button by text alone.
export const PRESS_RADIO = String.raw`
ObjC.import('AppKit');
ObjC.import('ApplicationServices');
function attr(element, name) {
  if (!element) return null;
  const out = Ref();
  return $.AXUIElementCopyAttributeValue(element, $(name), out) === 0
    ? ObjC.castRefToObject(out[0]) : null;
}
function value(element, name) {
  const item = attr(element, name);
  return item ? ObjC.unwrap(item) : null;
}
function list(element, name) {
  const items = attr(element, name);
  const result = [];
  if (items) for (let i = 0; i < +items.count; i++) result.push(items.objectAtIndex(i));
  return result;
}
function run() {
  if (!$.AXIsProcessTrusted()) return 'untrusted';
  const apps = $.NSRunningApplication.runningApplicationsWithBundleIdentifier('com.minimax.agent');
  if (+apps.count !== 1) return 'unavailable';
  const app = $.AXUIElementCreateApplication(apps.firstObject.processIdentifier);
  const data = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
  const choice = JSON.parse(ObjC.unwrap($.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding)));
  const id = 'questionnaire-title-' + choice.requestId + '-' + choice.stepId;
  const headings = [];
  // Only inspect containers that can host the native question. Chat history
  // may include thousands of unrelated table cells, links and text runs.
  const containers = ['AXWindow', 'AXGroup', 'AXWebArea', 'AXScrollArea',
    'AXList', 'AXListItem', 'AXSplitGroup', 'AXLayoutArea'];
  let nodes = 0;
  function visit(element, depth) {
    if (++nodes > 6000 || depth > 64) throw Error('tree limit');
    const role = value(element, 'AXRole');
    if (role === 'AXHeading' && value(element, 'AXDOMIdentifier') === id) headings.push(element);
    if (containers.includes(role))
      for (const child of list(element, 'AXChildren')) visit(child, depth + 1);
  }
  for (const window of list(app, 'AXWindows')) {
    if (value(window, 'AXTitle') === 'MiniMax Code') visit(window, 0);
  }
  if (headings.length !== 1) return 'ambiguous';
  const heading = headings[0];
  const card = attr(attr(attr(heading, 'AXParent'), 'AXParent'), 'AXParent');
  const groups = list(card, 'AXChildren').filter(el => value(el, 'AXRole') === 'AXRadioGroup');
  if (groups.length !== 1 || value(groups[0], 'AXDescription') !== choice.question)
    return 'mismatch';
  const radios = list(groups[0], 'AXChildren');
  if (radios.length !== choice.labels.length || radios.some((radio, i) =>
      value(radio, 'AXRole') !== 'AXRadioButton' || value(radio, 'AXEnabled') !== true ||
      value(radio, 'AXValue') !== 0 || value(radio, 'AXTitle') !== choice.labels[i]))
    return 'mismatch';
  if (value(heading, 'AXDOMIdentifier') !== id || value(heading, 'AXDescription') !== choice.question)
    return 'stale';
  return $.AXUIElementPerformAction(radios[choice.index], $('AXPress')) === 0 ? 'pressed' : 'failed';
}
`;
