import { memo, useRef } from 'react';
import { SUPPORT } from '../config/appConfig';
import { CloseIcon, HeartIcon, StarIcon } from './Icons';

export function SupportButton() {
    return (
        <button type="button" className="support-trigger" aria-haspopup="dialog"
            title="Support this project" aria-label="Support this project"
            onClick={() => document.getElementById('project-support').showModal()}>
            <HeartIcon /><span>Support this project</span>
        </button>
    );
}

function SupportLink({ online, href, children }) {
    return (
        <a href={online ? href : undefined} aria-disabled={!online}
            target="_blank" rel="noopener noreferrer">
            {children}<span aria-hidden="true">↗</span>
        </a>
    );
}

export const ProjectSupport = memo(function ProjectSupport({ online }) {
    const dialog = useRef(null);
    const close = () => dialog.current.close();
    return (
        <dialog id="project-support" ref={dialog} aria-labelledby="support-title"
            onKeyDown={(event) => event.stopPropagation()}
            onClose={() => {
                // Native focus restoration can lose its target when the offline view replaces the nav.
                if (document.activeElement === document.body) document.querySelector('.support-trigger')?.focus();
            }}>
            <header>
                <h2 id="support-title">Support Independent Innovation</h2>
                <button type="button" aria-label="Close support dialog" onClick={close}>
                    <CloseIcon size={18} />
                </button>
            </header>
            <p>Help keep live flight maps accessible and flight data reliable.</p>
            <div role="status">{!online && 'Connect to the internet to use these links.'}</div>
            {SUPPORT.github && <section className="support-star">
                <SupportLink online={online} href={SUPPORT.github}>
                    <StarIcon />Star on GitHub
                </SupportLink>
                <p>Help others discover this project by giving it a star on GitHub.</p>
            </section>}
            {SUPPORT.donation && <section>
                <SupportLink online={online} href={SUPPORT.donation}>
                    <HeartIcon />Support this project
                </SupportLink>
                <p>Choose an amount on NOWPayments for <strong>Dreamwebapp</strong>.</p>
                <p>Giving is optional. All features remain available to everyone. Contributions don’t guarantee extra features or services.</p>
            </section>}
            <button type="button" onClick={close}>Not now</button>
        </dialog>
    );
});
