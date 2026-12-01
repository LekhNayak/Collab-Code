import { Server } from 'lucide-react';
import { useServerStatus } from '../serverStatus';

// Shown only while the free-plan API is starting up (it sleeps when idle). The live region is always in
// the DOM so screen readers announce the text when it appears.
export default function ServerWakeBanner() {
    const status = useServerStatus();
    const waking = status === 'waking';
    return (
        <div role="status" aria-live="polite" className="pointer-events-none fixed inset-x-0 top-3 z-[60] flex justify-center px-3">
            {waking && (
                <div className="pointer-events-auto flex max-w-md items-center gap-2 rounded-lg border border-line bg-raised px-3 py-2 text-sm text-fg-2 shadow-sm">
                    {/* static icon: this can show for a minute, and infinite animations must stop within 5s */}
                    <Server aria-hidden="true" className="h-4 w-4 shrink-0 text-fg-3" />
                    <span>Starting the server. Free hosting sleeps when idle, so this can take up to a minute.</span>
                </div>
            )}
        </div>
    );
}
