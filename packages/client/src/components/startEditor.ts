/** Starts Monaco once what is on the page now has been painted: starting it holds everything else up for a moment.
 *  A tab in the background isn't painted, so there is a time limit: the editor is then ready when someone looks at it. */
export const startEditor = () =>
    new Promise<void>(resolve => {
        requestAnimationFrame(() => setTimeout(resolve));
        setTimeout(resolve, 200);
    }).then(() => import('./Editor'));
