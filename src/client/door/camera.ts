/** Reads QR codes from the camera: with the browser's own reader where there is one, otherwise with jsQR. */

interface Detector {
  detect(source: HTMLVideoElement): Promise<{ rawValue: string }[]>;
}
declare global {
  interface Window {
    BarcodeDetector?: {
      new (options: { formats: string[] }): Detector;
      getSupportedFormats(): Promise<string[]>;
    };
  }
}

type Reader = (video: HTMLVideoElement) => Promise<string | undefined>;

async function nativeReader(): Promise<Reader | undefined> {
  try {
    if (!(await window.BarcodeDetector?.getSupportedFormats())?.includes('qr_code')) return undefined;
    const detector = new (window.BarcodeDetector as NonNullable<Window['BarcodeDetector']>)({ formats: ['qr_code'] });
    return async (video) => (await detector.detect(video))[0]?.rawValue;
  } catch {
    return undefined;
  }
}

async function scriptReader(): Promise<Reader> {
  const { default: jsQR } = await import('jsqr');
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d', { willReadFrequently: true });
  return async (video) => {
    if (!context || !video.videoWidth) return undefined;
    const scale = Math.min(1, 640 / Math.max(video.videoWidth, video.videoHeight));
    canvas.width = Math.round(video.videoWidth * scale);
    canvas.height = Math.round(video.videoHeight * scale);
    context.drawImage(video, 0, 0, canvas.width, canvas.height);
    const { data, width, height } = context.getImageData(0, 0, canvas.width, canvas.height);
    return jsQR(data, width, height, { inversionAttempts: 'dontInvert' })?.data;
  };
}

// Loaded with the page and not with the camera: it must be in the offline copy.
export const reader: Promise<Reader> = nativeReader().then((native) => native ?? scriptReader());

export async function startCamera(video: HTMLVideoElement, seen: (code: string) => void): Promise<() => void> {
  const stream = await navigator.mediaDevices.getUserMedia({
    video: { facingMode: 'environment', width: { ideal: 1280 }, height: { ideal: 720 } },
    audio: false,
  });
  video.srcObject = stream;
  await video.play();
  const read = await reader;
  let running = true;
  (async () => {
    while (running) {
      if (!document.hidden && video.readyState >= video.HAVE_CURRENT_DATA) {
        const code = await read(video).catch(() => undefined);
        if (code && running) seen(code);
      }
      await new Promise((r) => setTimeout(r, 120));
    }
  })();
  return () => {
    running = false;
    for (const track of stream.getTracks()) track.stop();
    video.srcObject = null;
  };
}
