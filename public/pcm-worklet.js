// 마이크 입력을 Float32 프레임(128 샘플)으로 메인 스레드에 전달하는 AudioWorklet.
class PcmCapture extends AudioWorkletProcessor {
  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (channel && channel.length > 0) {
      // 버퍼가 재사용되므로 복사해서 전달
      this.port.postMessage(channel.slice(0));
    }
    return true;
  }
}
registerProcessor("pcm-capture", PcmCapture);
