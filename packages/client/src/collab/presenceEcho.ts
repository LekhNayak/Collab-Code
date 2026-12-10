// y-websocket sends back every presence (cursor) update it receives, not only its own. In a room of N people each
// cursor move reached the server N more times. This replaces its handler with one that sends only what changed here.
// (No runtime imports: the server's tests and the load test use this same file.)
import type { WebsocketProvider } from 'y-websocket';

export function stopPresenceEcho(provider: WebsocketProvider) {
    const send = provider._awarenessUpdateHandler;
    const ownChangesOnly = (changes: Parameters<typeof send>[0], origin: unknown) => {
        if (origin !== provider) send(changes, origin); // the provider is the origin of what came from the server
    };
    provider.awareness.off('update', send);
    provider.awareness.on('update', ownChangesOnly);
    provider._awarenessUpdateHandler = ownChangesOnly; // destroy() removes whatever is stored here
}
