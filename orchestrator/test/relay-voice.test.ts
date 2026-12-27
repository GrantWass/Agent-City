import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const hooks = vi.hoisted(() => ({ values: [] as any[], cursor: 0, effects: [] as (() => void)[] }));
vi.mock('react', async original => ({ ...await original<any>(),
  useState(initial: any) { const i = hooks.cursor++; if (!(i in hooks.values)) hooks.values[i] = initial; return [hooks.values[i], (value: any) => { hooks.values[i] = value; }]; },
  useRef(initial: any) { const i = hooks.cursor++; return hooks.values[i] ??= { current: initial }; },
  useEffect(effect: () => (() => void)) { const i = hooks.cursor++; if (!hooks.values[i]) { hooks.values[i] = true; hooks.effects.push(effect()); } },
}));
import { Dictation, ReadAloud } from '../../frontend/src/components/Voice';
import { speechText } from '../../frontend/src/components/AudioResponse';

function render(component: any, props: any) { hooks.cursor = 0; return component(props); }
function child(output: any, type: string) { return output.props.children.find((item: any) => item?.type === type); }
function deviceVoice() {
  const synth = { cancel: vi.fn(), speak: vi.fn(), getVoices: () => [{ lang: 'en-US', localService: true }] };
  Object.assign(window, { speechSynthesis: synth });
  vi.stubGlobal('SpeechSynthesisUtterance', class {
    voice: any; lang = ''; rate = 1; onstart: any; onend: any; onerror: any;
    constructor(public text: string) {}
  });
  return synth;
}
let fetchMock: any, recorders: any[], stream: any, getUserMedia: any;
beforeEach(() => {
  hooks.values = []; hooks.cursor = 0; hooks.effects = []; recorders = [];
  fetchMock = vi.fn();
  stream = { getTracks: () => [{ stop: vi.fn() }] };
  getUserMedia = vi.fn(async () => stream);
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('document', { querySelectorAll: () => [] });
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('URL', { createObjectURL: vi.fn(() => 'blob:audio'), revokeObjectURL: vi.fn() });
  vi.stubGlobal('MediaRecorder', class {
    static isTypeSupported() { return true; }
    state = 'inactive';
    ondataavailable: any; onstop: any; onerror: any;
    constructor(public media: any, public options: any) { recorders.push(this); }
    start() { this.state = 'recording'; }
    stop() { this.state = 'inactive'; this.ondataavailable?.({ data: new Blob(['speech']) }); void this.onstop?.(); }
  });
});
afterEach(() => { hooks.effects.forEach(cleanup => cleanup?.()); vi.unstubAllGlobals(); vi.useRealTimers(); });

it('records a clip and inserts the transcript the laptop returns', async () => {
  fetchMock.mockResolvedValue({ ok: true, json: async () => ({ text: '  Hello world  ' }) });
  const onText = vi.fn();
  render(Dictation, { onText }).props.children[0].props.onClick();
  await vi.waitFor(() => expect(recorders).toHaveLength(1));
  expect(getUserMedia).toHaveBeenCalledWith({ audio: true });
  expect(recorders[0].state).toBe('recording');
  render(Dictation, { onText }).props.children[0].props.onClick();
  await vi.waitFor(() => expect(onText).toHaveBeenCalledWith('Hello world'));
  expect(fetchMock).toHaveBeenCalledWith('/api/voice/transcribe', expect.objectContaining({
    method: 'POST', headers: { 'Content-Type': 'audio/mp4' },
  }));
});

it('explains when the laptop cannot transcribe the recording', async () => {
  fetchMock.mockResolvedValue({ ok: false, json: async () => ({ error: 'The laptop speech model is not installed.' }) });
  render(Dictation, { onText: vi.fn() }).props.children[0].props.onClick();
  await vi.waitFor(() => expect(recorders).toHaveLength(1));
  render(Dictation, { onText: vi.fn() }).props.children[0].props.onClick();
  const output = await vi.waitFor(() => {
    const current = render(Dictation, { onText: vi.fn() });
    expect(JSON.stringify(current)).toContain('speech model is not installed');
    return current;
  });
  expect(JSON.stringify(output)).toContain('Dictate');
});

it('falls back to the device voice when the laptop cannot create audio', async () => {
  fetchMock.mockRejectedValue(new Error('offline'));
  const synth = deviceVoice();
  const props = { text: 'Hello **world**' };
  render(ReadAloud, props).props.children[0].props.onClick();
  await vi.waitFor(() => expect(synth.speak).toHaveBeenCalledTimes(1));
  const utterance = synth.speak.mock.calls[0][0];
  expect(utterance.text).toBe('Hello world');
  expect(utterance.voice.localService).toBe(true);
  utterance.onstart(); utterance.onend();
  expect(child(render(ReadAloud, props), 'button').props.children).toBe('Read aloud');
});

it('reads long device-voice replies in chunks and stops without queuing more', async () => {
  fetchMock.mockRejectedValue(new Error('offline'));
  const synth = deviceVoice();
  const props = { text: 'This is a sentence. '.repeat(60) };
  render(ReadAloud, props).props.children[0].props.onClick();
  await vi.waitFor(() => expect(synth.speak).toHaveBeenCalled());
  const calls = synth.speak.mock.calls;
  const firstCount = calls.length;
  expect(firstCount).toBeGreaterThan(1);
  for (const [utterance] of calls) expect(utterance.text.length).toBeLessThanOrEqual(240);
  expect(render(ReadAloud, props).props.children[0].props.children).toBe('Stop reading');
  for (const [utterance] of calls) utterance.onend();
  expect(child(render(ReadAloud, props), 'button').props.children).toBe('Read aloud');
  // Start a second time, then stop; no further utterances are added.
  render(ReadAloud, props).props.children[0].props.onClick();
  await vi.waitFor(() => expect(synth.speak.mock.calls.length).toBe(firstCount * 2));
  const cancels = synth.cancel.mock.calls.length;
  const queued = synth.speak.mock.calls.length;
  render(ReadAloud, props).props.children[0].props.onClick();
  expect(synth.cancel.mock.calls.length).toBe(cancels + 1);
  expect(child(render(ReadAloud, props), 'button').props.children).toBe('Read aloud');
  synth.speak.mock.calls.at(-1)[0].onend();
  expect(synth.speak).toHaveBeenCalledTimes(queued);
});

it('asks the laptop for speech and plays the returned audio', async () => {
  fetchMock.mockResolvedValue({ ok: true, blob: async () => new Blob(['audio']) });
  render(ReadAloud, { text: 'Hello **world**' }).props.children[0].props.onClick();
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/voice/speak', expect.objectContaining({ method: 'POST' })));
  await vi.waitFor(() => expect(child(render(ReadAloud, { text: 'Hello **world**' }), 'audio')).toBeTruthy());
  const audio = child(render(ReadAloud, { text: 'Hello **world**' }), 'audio');
  expect(audio.props.src).toBe('blob:audio');
  expect(audio.props.controls).toBe(true);
});

it('reports audio generation failures instead of staying on a loading label', async () => {
  fetchMock.mockResolvedValue({ ok: false, json: async () => ({ error: 'Speech generation failed.' }) });
  render(ReadAloud, { text: 'Hello' }).props.children[0].props.onClick();
  await vi.waitFor(() => expect(JSON.stringify(render(ReadAloud, { text: 'Hello' }))).toContain('Speech generation failed.'));
  const output = render(ReadAloud, { text: 'Hello' });
  expect(child(output, 'button').props.children).toBe('Read aloud');
});

it('strips code fences, links and markdown before speaking', () => {
  expect(speechText('# Title\n```js\nsecret()\n```\nSee [the docs](https://example.com).')).toBe('Title\n Code block omitted. \nSee the docs.');
});
