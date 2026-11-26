import {build} from 'esbuild';
import {readFile, mkdir} from 'node:fs/promises';

const types = {'index.html': 'text/html; charset=utf-8', 'style.css': 'text/css; charset=utf-8', 'app.js': 'text/javascript; charset=utf-8'};
const assets = {};
for (const [name, type] of Object.entries(types)) assets['/' + name] = {body: await readFile('web/' + name, 'utf8'), type};
await mkdir('dist/server', {recursive: true});
await build({
    entryPoints: ['worker/index.mjs'], outfile: 'dist/server/index.js', bundle: true,
    format: 'esm', platform: 'browser', target: 'es2022',
    plugins: [{name: 'assets', setup(builder) {
        builder.onResolve({filter: /^olivia:assets$/}, () => ({path: 'assets', namespace: 'olivia'}));
        builder.onLoad({filter: /.*/, namespace: 'olivia'}, () => ({contents: 'export default ' + JSON.stringify(assets), loader: 'js'}));
    }}],
});
console.log('Built Olivia Worker with embedded HTML, CSS and JS.');
