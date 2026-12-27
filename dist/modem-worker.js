import { decode } from './modem.js';
import { fragment } from './modem-common.js';
globalThis.onmessage = ({ data }) => {
    try {
        globalThis.postMessage({ invitation: fragment(decode(data)) });
    }
    catch (error) {
        globalThis.postMessage({ error: error instanceof Error ? error.message : 'Invalid audio packet' });
    }
};
