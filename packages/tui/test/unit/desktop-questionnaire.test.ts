import { describe, expect, it, vi } from 'vitest';
import type { TuiQuestionnaireRequest } from '../../src/runtime/port.js';
import { runInNewContext } from 'node:vm';
import {
  PRESS_RADIO,
  submitDesktopChoice,
} from '../../src/runtime/adapters/desktop-questionnaire.js';

const ask: TuiQuestionnaireRequest = {
  schemaVersion: 2,
  id: 'ask',
  mode: 'questionnaire',
  responseMode: 'sync',
  requester: { sessionId: 'worker', agentName: 'mavis', runId: 'turn', toolCallId: 'call' },
  presentation: { replaceComposer: true, showProgress: true, allowBackNavigation: true },
  steps: [
    {
      id: 'step',
      question: 'Format?',
      selectionMode: 0,
      required: true,
      allowOther: true,
      otherPlaceholder: 'Others...',
      options: [
        { id: 'md', label: 'Markdown' },
        { id: 'text', label: 'Plain text' },
      ],
    },
  ],
};
const answer = [{ stepId: 'step', selectedOptionIds: ['text'] }];
function fixture() {
  const pending = vi.fn(async (): Promise<TuiQuestionnaireRequest | undefined> => ask);
  const press = vi.fn(async () => undefined);
  const receipt = vi.fn(async () => ({ sessionId: 'worker', status: 'answered', answers: answer }));
  receipt.mockResolvedValueOnce({ sessionId: 'worker', status: 'pending', answers: [] });
  return { pending, press, receipt };
}

describe('Desktop questionnaire handoff', () => {
  it('uses the selected option index only after reading back the original Worker and step', async () => {
    const deps = fixture();
    await expect(submitDesktopChoice(ask, answer, deps)).resolves.toBe(true);
    expect(deps.pending).toHaveBeenCalledExactlyOnceWith('mavis', 'worker');
    expect(deps.press).toHaveBeenCalledExactlyOnceWith({
      requestId: 'ask',
      stepId: 'step',
      question: 'Format?',
      labels: ['Markdown', 'Plain text'],
      index: 1,
    });
    expect(deps.receipt).toHaveBeenCalledTimes(2);
    expect(deps.receipt).toHaveBeenCalledWith('mavis', 'ask');
  });

  it.each([
    { mode: 'plan' },
    { mode: 'plugin-preparation' },
    { mode: 'feature-enable' },
    { modePayload: { featureKey: 'feature' } },
    { responseMode: undefined },
    { expiresAt: 1 },
    { steps: [{ ...ask.steps[0], image: { src: 'image.png' } }] },
    {
      steps: [
        { ...ask.steps[0], options: [{ id: 'text', label: 'Plain text', image: { src: 'x' } }] },
      ],
    },
    {
      steps: [
        {
          ...ask.steps[0],
          options: [
            { id: 'text', label: 'A' },
            { id: 'md', label: 'A' },
          ],
        },
      ],
    },
    { requester: undefined },
    { steps: [] },
    { steps: [...ask.steps, ...ask.steps] },
    { steps: [{ ...ask.steps[0], selectionMode: 1 as const }] },
  ])(
    'never maps a special or unsupported request through a radio button (%#)',
    async (override) => {
      const deps = fixture();
      await expect(submitDesktopChoice({ ...ask, ...override }, answer, deps)).rejects.toThrow();
      expect(deps.press).not.toHaveBeenCalled();
    },
  );

  it.each([
    { stepId: 'other' },
    { selectedOther: true },
    { skipped: true },
    { selectedOptionIds: ['missing'] },
    { selectedOptionIds: ['text', 'md'] },
    { otherText: 'custom' },
  ])('never guesses an option for a malformed or custom reply (%#)', async (override) => {
    const deps = fixture();
    await expect(submitDesktopChoice(ask, [{ ...answer[0], ...override }], deps)).rejects.toThrow();
    expect(deps.press).not.toHaveBeenCalled();
  });

  it.each([
    undefined,
    { ...ask, id: 'replacement' },
    { ...ask, requester: { ...ask.requester!, sessionId: 'other' } },
    { ...ask, requester: { ...ask.requester!, runId: 'other' } },
    { ...ask, requester: { ...ask.requester!, toolCallId: 'other' } },
    { ...ask, steps: [{ ...ask.steps[0], description: 'Changed conditions' }] },
    { ...ask, steps: [{ ...ask.steps[0], question: 'New?' }] },
    { ...ask, steps: [{ ...ask.steps[0], options: [...ask.steps[0].options!].reverse() }] },
  ])('rejects a stale selection without pressing a different card (%#)', async (current) => {
    const deps = fixture();
    deps.pending.mockResolvedValue(current);
    await expect(submitDesktopChoice(ask, answer, deps)).rejects.toThrow();
    expect(deps.press).not.toHaveBeenCalled();
  });

  it('matches a live single-select event to its numeric storage projection', async () => {
    const deps = fixture();
    const request: TuiQuestionnaireRequest = {
      ...ask,
      steps: [{ ...ask.steps[0], selectionMode: 'single' }],
    };
    await expect(submitDesktopChoice(request, answer, deps)).resolves.toBe(true);
    expect(deps.press).toHaveBeenCalledOnce();
  });

  it('does not press after another surface settled the request', async () => {
    const deps = fixture();
    deps.receipt
      .mockReset()
      .mockResolvedValue({ sessionId: 'worker', status: 'answered', answers: answer });
    await expect(submitDesktopChoice(ask, answer, deps)).rejects.toMatchObject({
      code: 'QUESTIONNAIRE_ALREADY_ANSWERED',
    });
    expect(deps.press).not.toHaveBeenCalled();
  });

  it('fails closed when Desktop does not confirm the choice and never repeats the press', async () => {
    vi.useFakeTimers();
    try {
      const deps = fixture();
      deps.receipt.mockResolvedValue({ sessionId: 'worker', status: 'pending', answers: [] });
      const result = expect(submitDesktopChoice(ask, answer, deps)).rejects.toThrow(
        'No answer receipt',
      );
      await vi.advanceTimersByTimeAsync(3_000);
      await result;
      expect(deps.press).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not treat a different answer winning a race as our own', async () => {
    const deps = fixture();
    deps.receipt.mockResolvedValue({
      sessionId: 'worker',
      status: 'answered',
      answers: [{ stepId: 'step', selectedOptionIds: ['md'] }],
    });
    await expect(submitDesktopChoice(ask, answer, deps)).rejects.toMatchObject({
      code: 'QUESTIONNAIRE_ALREADY_ANSWERED',
    });
    expect(deps.press).toHaveBeenCalledTimes(1);
  });
});

// Exercise the exact static helper with an in-memory Accessibility tree. No macOS
// access, UI input or process launches are required for these tests.
function accessibilityTree() {
  type Element = Record<string, unknown>;
  const items = (children: Element[]) => ({
    count: children.length,
    objectAtIndex: (i: number) => children[i],
  });
  const heading: Element = {
    AXRole: 'AXHeading',
    AXDOMIdentifier: 'questionnaire-title-ask-step',
    AXDescription: 'Format?',
  };
  const radios: Element[] = ['Markdown', 'Plain text'].map((AXTitle) => ({
    AXTitle,
    AXRole: 'AXRadioButton',
    AXEnabled: true,
    AXValue: 0,
  }));
  const group: Element = {
    AXRole: 'AXRadioGroup',
    AXDescription: 'Format?',
    AXChildren: items(radios),
  };
  const header = { AXRole: 'AXGroup', AXChildren: items([heading]) };
  const card = {
    AXRole: 'AXGroup',
    AXChildren: items([header, group, { AXRole: 'AXButton', AXTitle: 'Skip' }]),
  };
  heading.AXParent = { AXParent: { AXParent: card } };
  const window = { AXRole: 'AXWindow', AXTitle: 'MiniMax Code', AXChildren: items([card]) };
  const action = vi.fn(() => 0);
  const identity = (item: unknown) => item;
  const api = Object.assign(identity, {
    AXIsProcessTrusted: () => true,
    NSRunningApplication: {
      runningApplicationsWithBundleIdentifier: () => ({
        count: 1,
        firstObject: { processIdentifier: 123 },
      }),
    },
    AXUIElementCreateApplication: () => ({ AXWindows: items([window]) }),
    NSFileHandle: {
      fileHandleWithStandardInput: {
        readDataToEndOfFile: JSON.stringify({
          requestId: 'ask',
          stepId: 'step',
          question: 'Format?',
          labels: ['Markdown', 'Plain text'],
          index: 1,
        }),
      },
    },
    NSString: { alloc: { initWithDataEncoding: identity } },
    AXUIElementCopyAttributeValue: (element: Element, key: string, out: unknown[]) => {
      if (!(key in element)) return -1;
      out[0] = { wrapped: element[key] };
      return 0;
    },
    AXUIElementPerformAction: action,
  });
  const run = () =>
    runInNewContext(`${PRESS_RADIO}\nrun()`, {
      $: api,
      Ref: () => [],
      ObjC: {
        import: vi.fn(),
        castRefToObject: (ref: { wrapped: unknown }) =>
          typeof ref.wrapped === 'object' ? ref.wrapped : ref,
        unwrap: (ref: { wrapped?: unknown }) => ref.wrapped ?? ref,
      },
    });
  return { run, action, heading, group, radios, api, window };
}

describe('macOS radio control matching', () => {
  it('ignores table contents in long chat history before a real card', () => {
    const tree = accessibilityTree();
    const card = tree.window.AXChildren.objectAtIndex(0);
    const table = {
      AXRole: 'AXTable',
      AXChildren: { count: 6500, objectAtIndex: () => ({ AXRole: 'AXCell' }) },
    };
    tree.window.AXChildren = { count: 2, objectAtIndex: (i) => (i ? card : table) };
    expect(tree.run()).toBe('pressed');
    expect(tree.action).toHaveBeenCalledOnce();
  });

  it('presses exactly one enabled radio in the original question', () => {
    const tree = accessibilityTree();
    expect(tree.run()).toBe('pressed');
    expect(tree.action).toHaveBeenCalledExactlyOnceWith(tree.radios[1], 'AXPress');
  });

  it.each([
    'missing accessibility',
    'other window',
    'different ID',
    'changed question',
    'changed label',
    'disabled radio',
    'already selected',
    'non-radio button',
    'duplicate card',
  ])('does nothing for %s', (reason) => {
    const tree = accessibilityTree();
    if (reason === 'missing accessibility') tree.api.AXIsProcessTrusted = () => false;
    if (reason === 'other window') tree.window.AXTitle = 'Other';
    if (reason === 'different ID') tree.heading.AXDOMIdentifier = 'questionnaire-title-other-step';
    if (reason === 'changed question') tree.group.AXDescription = 'New?';
    if (reason === 'changed label') tree.radios[0].AXTitle = 'New';
    if (reason === 'disabled radio') tree.radios[1].AXEnabled = false;
    if (reason === 'already selected') tree.radios[0].AXValue = 1;
    if (reason === 'non-radio button') tree.radios[1].AXRole = 'AXButton';
    if (reason === 'duplicate card') tree.window.AXChildren.count = 2;
    if (reason === 'duplicate card') tree.window.AXChildren.objectAtIndex = () => tree.heading;
    expect(tree.run()).not.toBe('pressed');
    expect(tree.action).not.toHaveBeenCalled();
  });
});
