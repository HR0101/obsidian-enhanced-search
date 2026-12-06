import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SpaceLongPressController,
  type VoiceRecordingSource,
} from "../src/core/spaceLongPress";

describe("SpaceLongPressController", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function createHarness(longPressMs = 350) {
    const events: string[] = [];
    const controller = new SpaceLongPressController({
      getLongPressMs: () => longPressMs,
      onInsertSpace: () => events.push("insertSpace"),
      onStartRecording: (src: VoiceRecordingSource) => events.push(`start:${src}`),
      onStopRecording: () => events.push("stop"),
      onCancelRecording: () => events.push("cancelRec"),
      onCancelProcessing: () => events.push("cancelProc"),
    });
    return { controller, events };
  }

  it("スペース短押しは通常のスペース入力になる", () => {
    const { controller, events } = createHarness(350);

    const down = controller.handleKeyDown({ key: " ", code: "Space" });
    expect(down).toEqual({ handled: true, preventDefault: true });
    expect(controller.getState()).toBe("arming");

    vi.advanceTimersByTime(150);
    const up = controller.handleKeyUp({ key: " ", code: "Space" });
    expect(up).toEqual({ handled: true, preventDefault: true });
    expect(controller.getState()).toBe("idle");
    expect(events).toEqual(["insertSpace"]);

    // 解放後にタイマーが誤発火しない
    vi.advanceTimersByTime(500);
    expect(events).toEqual(["insertSpace"]);
  });

  it("高速タイピングでスペースを離す前に次の文字を打つとスペースが先にフラッシュされる", () => {
    const { controller, events } = createHarness(350);

    controller.handleKeyDown({ key: " ", code: "Space" });
    vi.advanceTimersByTime(40);
    const nextKey = controller.handleKeyDown({ key: "b", code: "KeyB" });

    expect(nextKey).toEqual({ handled: false, preventDefault: false });
    expect(controller.getState()).toBe("idle");
    expect(events).toEqual(["insertSpace"]);

    // 後から来たスペース解放で二重スペースにならない
    const up = controller.handleKeyUp({ key: " ", code: "Space" });
    expect(up).toEqual({ handled: false, preventDefault: false });
    expect(events).toEqual(["insertSpace"]);
  });

  it("スペース長押しで録音開始し、キーリピートを抑止し、離すと停止＆処理へ遷移する", () => {
    const { controller, events } = createHarness(350);

    controller.handleKeyDown({ key: " ", code: "Space" });
    vi.advanceTimersByTime(200);
    expect(controller.handleKeyDown({ key: " ", code: "Space", repeat: true })).toEqual({
      handled: true,
      preventDefault: true,
    });
    expect(events).toEqual([]);

    vi.advanceTimersByTime(150);
    expect(controller.getState()).toBe("recording");
    expect(controller.getRecordingSource()).toBe("space");
    expect(events).toEqual(["start:space"]);

    // 録音中のリピートや誤打鍵は抑止
    expect(controller.handleKeyDown({ key: " ", code: "Space", repeat: true })).toEqual({
      handled: true,
      preventDefault: true,
    });
    expect(controller.handleKeyDown({ key: "a", code: "KeyA" })).toEqual({
      handled: true,
      preventDefault: true,
    });

    // スペースを離すと録音終了 -> processing
    const up = controller.handleKeyUp({ key: " ", code: "Space" });
    expect(up).toEqual({ handled: true, preventDefault: true });
    expect(controller.getState()).toBe("processing");
    expect(events).toEqual(["start:space", "stop"]);

    controller.resetToIdle();
    expect(controller.getState()).toBe("idle");
  });

  it("IME変換中および修飾キー併用時はスペースを一切横取りしない", () => {
    const { controller, events } = createHarness(350);

    expect(
      controller.handleKeyDown({ key: " ", code: "Space", isComposing: true })
    ).toEqual({ handled: false, preventDefault: false });

    expect(
      controller.handleKeyDown({
        key: "Process",
        code: "Space",
        keyCode: 229,
        isComposing: true,
      })
    ).toEqual({ handled: false, preventDefault: false });

    expect(
      controller.handleKeyDown({ key: " ", code: "Space", metaKey: true })
    ).toEqual({ handled: false, preventDefault: false });

    expect(
      controller.handleKeyDown({ key: " ", code: "Space", shiftKey: true })
    ).toEqual({ handled: false, preventDefault: false });

    expect(controller.getState()).toBe("idle");
    expect(events).toEqual([]);
  });

  it("macOS日本語IMEオン・未変換状態(keyCode=229, key=Process, isComposing=false)でもスペース長押しが動作する", () => {
    const { controller, events } = createHarness(350);

    const down = controller.handleKeyDown({
      key: "Process",
      code: "Space",
      keyCode: 229,
      isComposing: false,
    });
    expect(down).toEqual({ handled: true, preventDefault: true });
    expect(controller.getState()).toBe("arming");

    vi.advanceTimersByTime(350);
    expect(controller.getState()).toBe("recording");
    expect(events).toEqual(["start:space"]);

    const up = controller.handleKeyUp({
      key: " ",
      code: "Space",
      keyCode: 32,
      isComposing: false,
    });
    expect(up).toEqual({ handled: true, preventDefault: true });
    expect(controller.getState()).toBe("processing");
    expect(events).toEqual(["start:space", "stop"]);
  });

  it("スペース直後のIME開始(compositionstart)で保留スペースをフラッシュする", () => {
    const { controller, events } = createHarness(350);

    controller.handleKeyDown({ key: " ", code: "Space" });
    controller.handleCompositionStart();
    expect(controller.getState()).toBe("idle");
    expect(events).toEqual(["insertSpace"]);
  });

  it("録音中・解析中のEscapeと、Push-to-Talk中のフォーカス喪失で安全にキャンセルする", () => {
    const { controller, events } = createHarness(350);

    // 録音中に Esc
    controller.handleKeyDown({ key: " ", code: "Space" });
    vi.advanceTimersByTime(350);
    expect(controller.handleKeyDown({ key: "Escape" })).toEqual({
      handled: true,
      preventDefault: true,
    });
    expect(controller.getState()).toBe("idle");
    expect(events).toEqual(["start:space", "cancelRec"]);

    // フォーカス喪失
    controller.handleKeyDown({ key: " ", code: "Space" });
    vi.advanceTimersByTime(350);
    controller.handleBlur();
    expect(controller.getState()).toBe("idle");
    expect(events).toEqual(["start:space", "cancelRec", "start:space", "cancelRec"]);

    // 解析中に Esc
    controller.handleKeyDown({ key: " ", code: "Space" });
    vi.advanceTimersByTime(350);
    controller.handleKeyUp({ key: " ", code: "Space" });
    expect(controller.getState()).toBe("processing");
    expect(controller.handleKeyDown({ key: "Escape" })).toEqual({
      handled: true,
      preventDefault: true,
    });
    expect(controller.getState()).toBe("idle");
    expect(events[events.length - 1]).toBe("cancelProc");
  });

  it("マイクボタンによる手動録音トグルはフォーカス喪失しても継続し再クリックで終了する", () => {
    const { controller, events } = createHarness(350);

    controller.toggleManualRecording();
    expect(controller.getState()).toBe("recording");
    expect(controller.getRecordingSource()).toBe("manual");

    // マイクボタン手動録音中は入力欄からフォーカスが外れても録音を止めない
    controller.handleBlur();
    expect(controller.getState()).toBe("recording");

    controller.toggleManualRecording();
    expect(controller.getState()).toBe("processing");
    expect(events).toEqual(["start:manual", "stop"]);
  });
});
