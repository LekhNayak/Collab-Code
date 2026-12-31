/** Starts Monaco once what is on the page now has been painted: starting it holds everything else up for a moment */
export const startEditor = () =>
    new Promise<void>(resolve => requestAnimationFrame(() => setTimeout(resolve))).then(() => import('./Editor'));
