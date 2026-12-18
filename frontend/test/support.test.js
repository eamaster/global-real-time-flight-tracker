import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';
import { projectLinks, SUPPORT } from '../src/config/appConfig.js';

test('reviewed public destinations agree with README and funding', () => {
    const read = path => readFileSync(new URL('../../' + path, import.meta.url), 'utf8');
    assert.equal(SUPPORT.github, 'https://github.com/eamaster/global-real-time-flight-tracker');
    assert.equal(SUPPORT.donation, 'https://nowpayments.io/donation/hesam_innovation');
    assert.equal(read('.github/FUNDING.yml').trim(), `custom: ["${SUPPORT.donation}"]`);
    for (const href of Object.values(SUPPORT)) assert.ok(read('README.md').includes(`](${href})`));
});

test('unknown visibility, private repositories and untrusted paths fail closed', () => {
    for (const visibility of ['private', undefined, 'internal']) {
        assert.equal(projectLinks('owner/repo', visibility).github, null);
    }
    for (const value of ['https://evil.example', 'owner/..', 'x/y?redirect=z', 'a/b/c', null]) {
        assert.deepEqual(projectLinks(value, 'public', value), { github: null, donation: null });
    }
});

test('support starts closed, with secure links only while online', async () => {
    const server = await createServer({ server: { middlewareMode: true, hmr: false }, optimizeDeps: { noDiscovery: true } });
    try {
        const { ProjectSupport, SupportButton } = await server.ssrLoadModule('/src/components/ProjectSupport.jsx');
        assert.match(renderToStaticMarkup(createElement(SupportButton)), /aria-haspopup="dialog"/);
        const render = online => renderToStaticMarkup(createElement(ProjectSupport, { online }));
        const markup = render(true);
        assert.doesNotMatch(markup, /<dialog[^>]* open|<(iframe|script|form)/);
        for (const href of Object.values(SUPPORT)) {
            assert.ok(markup.includes(`href="${href}" aria-disabled="false" target="_blank" rel="noopener noreferrer"`));
        }
        assert.doesNotMatch(render(false), /href=/);
        assert.match(render(false), /Connect to the internet/);
    } finally {
        await server.close();
    }
});
