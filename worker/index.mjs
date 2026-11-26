import assets from 'olivia:assets';
import {handleAPI} from './api.mjs';

export default {
    async fetch(request, env) {
        const path = new URL(request.url).pathname;
        let response;
        if (path.startsWith('/api/')) {
            response = await handleAPI(request, env);
        } else {
            const asset = assets[path === '/' ? '/index.html' : path];
            response = asset && ['GET', 'HEAD'].includes(request.method)
                ? new Response(request.method === 'HEAD' ? null : asset.body, {headers: {'Content-Type': asset.type}})
                : new Response('Not found', {status: 404});
        }
        response.headers.set('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
        response.headers.set('X-Content-Type-Options', 'nosniff');
        response.headers.set('Referrer-Policy', 'no-referrer');
        response.headers.set('Cache-Control', 'no-store');
        response.headers.set('Strict-Transport-Security', 'max-age=31536000');
        return response;
    }
};
