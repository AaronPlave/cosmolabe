import { decodeCassiniVicar, type VicarDecodeReply } from '../lib/cassini-vicar';

const reply = (message: VicarDecodeReply, transfer: Transferable[] = []) => self.postMessage(message, { transfer });

self.onmessage = (event: MessageEvent<Parameters<typeof decodeCassiniVicar>>) => {
  try {
    const { width, height, source } = decodeCassiniVicar(...event.data) as { width: number; height: number; source: Uint8Array };
    reply({ image: { width, height, source } }, [source.buffer]);
  } catch (error) { reply({ error: error instanceof Error ? error.message : String(error) }); }
};
