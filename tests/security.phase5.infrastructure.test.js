'use strict';

const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const read = (relativePath) => fs.readFileSync(path.join(root, relativePath), 'utf8');

describe('Phase 5 production infrastructure contracts', () => {
  test('PM2 remains a single non-clustered process bound to loopback', () => {
    const ecosystem = require('../ecosystem.config');
    const app = ecosystem.apps[0];
    expect(app.exec_mode).toBe('fork');
    expect(app.instances).toBe(1);
    expect(app.env).toEqual(expect.objectContaining({
      NODE_ENV: 'production', HOST: '127.0.0.1', PORT: 5000
    }));
    expect(JSON.stringify(app)).not.toMatch(/(?:secret|password|private.?key|mongodb\+srv)/i);
  });

  test('Nginx template preserves edge, upload, SSE, and trust-proxy assumptions', () => {
    const nginx = read('deploy/nginx/rozna-comarker.conf.example');
    expect(nginx).toContain('proxy_pass http://127.0.0.1:5000');
    expect(nginx).toContain('client_max_body_size 52m');
    expect(nginx).toMatch(/location = \/api\/notifications\/stream[\s\S]*proxy_buffering off;/);
    expect(nginx).toMatch(/location = \/api\/notifications\/stream[\s\S]*proxy_cache off;/);
    expect(nginx).toContain('proxy_set_header X-Forwarded-For $remote_addr');
    expect(nginx).toContain('Content-Security-Policy-Report-Only');
    expect(nginx).not.toMatch(/add_header Content-Security-Policy\s+"/);
    // Copyleaks webhooks: 10 MB bodies, proxied like location / with the overwritten X-Forwarded-For
    const webhooks = (nginx.match(/location \/api\/similarity\/webhooks\/ \{[^}]*\}/u) || [''])[0];
    expect(webhooks).toContain('client_max_body_size 10m;');
    expect(webhooks).toContain('proxy_pass http://127.0.0.1:5000;');
    expect(webhooks).toContain('proxy_set_header X-Forwarded-For $remote_addr;');
    expect(webhooks).toContain('proxy_set_header X-Forwarded-Proto $scheme;');
  });

  describe('Nginx template headers and redirects', () => {
    const FRONTEND = 'comarkers.roznahub.com', API = 'comarkerback.roznahub.com';
    // Comments are dropped, so a rule that is only described in a comment does not count.
    const lines = read('deploy/nginx/rozna-comarker.conf.example').split(/\r?\n/u).map(line => line.replace(/(^|\s)#.*$/u, '').trim());
    const config = lines.filter(Boolean).join('\n');
    /** Every block whose opening line starts with `name`, as its full text (braces inside quotes or regexes are not used by the template). */
    const blocks = name => {
      const found = [];
      for (let i = 0; i < lines.length; i += 1) {
        if (!lines[i].startsWith(name) || !lines[i].endsWith('{')) continue;
        let depth = 0, end = i;
        for (; end < lines.length; end += 1) {
          if (lines[end].endsWith('{')) depth += 1;
          if (lines[end] === '}') depth -= 1;
          if (depth === 0) break;
        }
        found.push(lines.slice(i, end + 1).filter(Boolean).join('\n'));
      }
      return found;
    };
    const policy = (config.match(/add_header Content-Security-Policy-Report-Only "([^"]+)"/u) || [])[1] || '';
    const sources = directive => (policy.split(';').map(part => part.trim().split(/\s+/u)).find(([name]) => name === directive) || []).slice(1);

    test('the browser may use the microphone and the camera on our own pages only (speaking recorder, photo of an essay)', () => {
      const permissions = (config.match(/add_header Permissions-Policy '([^']+)'/u) || [])[1] || '';
      expect(permissions).toContain('microphone=(self)');
      expect(permissions).toContain('camera=(self)');
      expect(permissions).toContain('geolocation=()');
      expect(permissions).not.toContain('stripe');
    });

    test('the content policy stays report-only and lists what the app really loads', () => {
      expect(config).not.toMatch(/add_header Content-Security-Policy\s/u);
      expect(sources('script-src')).toEqual(expect.arrayContaining(["'self'", 'https://apis.google.com', 'https://www.paypal.com', 'https://www.paypalobjects.com']));
      expect(sources('script-src')).not.toContain("'unsafe-inline'");
      expect(sources('img-src')).toEqual(expect.arrayContaining([`https://${API}`, 'https://ui-avatars.com', 'https://*.googleusercontent.com', 'blob:']));
      expect(sources('media-src')).toEqual(expect.arrayContaining(['blob:', `https://${API}`]));
      expect(sources('connect-src')).toEqual(expect.arrayContaining([`https://${API}`, 'https://*.googleapis.com', 'https://www.paypal.com']));
      expect(sources('frame-src')).toEqual(expect.arrayContaining(['blob:', 'https://accounts.google.com', 'https://www.paypal.com']));
      expect(sources('object-src')).toEqual(["'none'"]);
      expect(sources('frame-ancestors')).toEqual(["'none'"]);
      // Stripe is not used, and Trusted Types breaks Google sign-in.
      expect(policy).not.toMatch(/stripe|trusted-types/u);
    });

    test('no location sets its own header: one add_header there silently drops every server-level security header', () => {
      const locations = blocks('location ');
      expect(locations.length).toBeGreaterThan(4);
      for (const location of locations) expect(location).not.toContain('add_header');
      // The cache rules come from a map instead, so they live beside the security headers.
      expect(config).toMatch(/map \$uri \$rozna_cache_control \{/u);
      expect(config).toMatch(/add_header Cache-Control \$rozna_cache_control;/u);
    });

    test('plain HTTP goes to HTTPS on both names, and www goes to the main name, always to a fixed address', () => {
      const servers = blocks('server {');
      const redirectFor = (name, port) => servers.find(server => new RegExp(`server_name [^;]*\\b${name.replace(/\./gu, '\\.')}\\b`, 'u').test(server)
        && new RegExp(`listen ${port}\\b`, 'u').test(server) && server.includes('return 301')) || '';
      expect(redirectFor(FRONTEND, 80)).toContain(`return 301 https://${FRONTEND}$request_uri;`);
      expect(redirectFor(`www.${FRONTEND}`, 80)).toContain(`return 301 https://${FRONTEND}$request_uri;`);
      expect(redirectFor(`www.${FRONTEND}`, 443)).toContain(`return 301 https://${FRONTEND}$request_uri;`);
      expect(redirectFor(API, 80)).toContain(`return 301 https://${API}$request_uri;`);
      for (const server of servers.filter(item => /listen 80\b/u.test(item))) expect(server).toContain('/.well-known/acme-challenge/');
      // $host is sent by the visitor: a redirect must never repeat it.
      expect(config).not.toMatch(/return 301 [^;]*\$host/u);
    });
  });

  test('external verifier is opt-in and package verification stays offline', () => {
    const verifier = read('scripts/verify-production-security.js');
    const packageJson = require('../package.json');
    expect(verifier).toContain("config.live === config.dryRun");
    expect(packageJson.scripts['verify:production-security']).toContain('--dry-run');
  });
});
