/* ── ASCII meadow window ──────────────────────────────────────────────
   Renders the loop as a bare window of coloured ASCII art.

   One WebGL quad does the whole job: the fragment shader samples the video
   once per character cell, turns luminance into a glyph, samples that glyph
   from an atlas, and tints it with the video's colour. Without WebGL a
   coarser 2D-canvas renderer takes over. The canvas is sized from its own
   CSS box, rendered at up to 2.5x for crisp glyphs, and stays 9:16 like the
   source clip. The canvas is transparent, so a second canvas can hold a
   blurred copy of the glyphs behind it for a coloured bloom while the main
   glyphs stay crisp.

   The stage only runs while it is on screen and the tab is visible, and it
   draws only when the video has a new frame (the loop is encoded at 24 fps),
   not every rAF. */

(function () {
    'use strict';

    var RAMP = ' .:-=+*#%@';
    var ATLAS_TILE_H = 96;
    var ATLAS_TILE_W = 58;
    var VIDEO_TOP = 0;         // the window is 9:16 like the clip: show the whole frame
    var MAX_PIXELS = 3.0e6;    // drawing-buffer budget

    var stages = Array.prototype.slice.call(
        document.querySelectorAll('[data-ascii-stage]')
    );
    if (!stages.length) return;

    var activeStages = 0;
    var reducedQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
    var debug = { stages: [] };
    window.__asciiSocials = debug;

    stages.forEach(function (root) {
        var stage = createStage(root);
        if (stage) debug.stages.push(stage);
    });

    function createStage(root) {
        var canvas = root.querySelector('.ss-ascii');
        var bloomCanvas = root.querySelector('.ss-bloom');
        var video = root.querySelector('.ss-video');
        var src = root.getAttribute('data-video-src');
        if (!canvas || !video || !src) return null;

        var ctx2d = null;
        var gl = null;
        var program = null;
        var quad = null;
        var positionAttrib = -1;
        var uniforms = {};
        var atlasTexture = null;
        var videoTexture = null;
        var bloomCtx = bloomCanvas ? bloomCanvas.getContext('2d') : null;
        var sampleCanvas = null;
        var sampleCtx = null;
        var palette = Object.create(null);
        var debugAtlas = null;

        var width = 0, height = 0;
        var pxScale = 1;
        var cellCssW = 7, cellCssH = 12;
        var cellOverride = 0;
        var bufferW = 0, bufferH = 0;

        var visible = false;
        var started = false;
        var running = false;
        var raf = 0;
        var lastDraw = 0;
        var lastTime = -1;
        var staticMode = reducedQuery.matches;
        var resizeTimer = 0;
        var entered = false;
        var hasFrame = false;

        function clamp(value, min, max) {
            return value < min ? min : value > max ? max : value;
        }

        function setEntered() {
            if (entered) return;
            entered = true;
            root.classList.add('ss-enter');
        }

        // ── Video ──────────────────────────────────────────────────────

        function loadVideo() {
            if (started) return;
            started = true;
            video.muted = true;
            video.defaultMuted = true;
            video.loop = true;
            video.playsInline = true;
            video.setAttribute('muted', '');
            video.setAttribute('playsinline', '');
            video.src = src;
            video.load();
        }

        function play() {
            if (!started || staticMode) return;
            var playing = video.play();
            if (playing && typeof playing.catch === 'function') {
                playing.catch(function () {
                    // Autoplay refused: still show whatever frame we can get.
                    drawWhenReady();
                });
            }
        }

        function drawWhenReady() {
            if (video.readyState >= 2) {
                draw();
                return;
            }
            var onReady = function () {
                video.removeEventListener('loadeddata', onReady);
                if (staticMode) seekStaticFrame();
                draw();
            };
            video.addEventListener('loadeddata', onReady);
        }

        function seekStaticFrame() {
            if (!staticMode) return;
            var target = video.duration && isFinite(video.duration)
                ? Math.min(1.6, video.duration * 0.2)
                : 0.5;
            var onSeeked = function () {
                video.removeEventListener('seeked', onSeeked);
                draw();
            };
            video.addEventListener('seeked', onSeeked);
            try {
                video.currentTime = target;
            } catch (error) {
                draw();
            }
            video.pause();
        }

        // ── Sizing ─────────────────────────────────────────────────────

        function scheduleSize() {
            clearTimeout(resizeTimer);
            resizeTimer = setTimeout(size, 120);
        }

        function size() {
            // Measure the canvas, not the stage: it lives inside the window.
            var rect = canvas.getBoundingClientRect();
            if (rect.width < 2 || rect.height < 2) return;
            width = rect.width;
            height = rect.height;

            var budget = Math.sqrt(MAX_PIXELS / (width * height));
            // Supersample at least 1.5x and follow HiDPI screens up to 2.5x.
            pxScale = clamp(window.devicePixelRatio || 1, 1.5, 2.5);
            pxScale = Math.min(pxScale, budget);

            bufferW = Math.max(2, Math.round(width * pxScale));
            bufferH = Math.max(2, Math.round(height * pxScale));

            cellCssW = cellOverride || clamp(Math.round(width / 64), 4, 8);
            cellCssH = Math.round(cellCssW * 1.66);

            canvas.width = bufferW;
            canvas.height = bufferH;

            if (bloomCtx) {
                var bloomW = Math.max(120, Math.round(bufferW * 0.5));
                var bloomH = Math.max(210, Math.round(bufferH * 0.5));
                if (bloomCanvas.width !== bloomW || bloomCanvas.height !== bloomH) {
                    bloomCanvas.width = bloomW;
                    bloomCanvas.height = bloomH;
                }
            }

            if (gl) {
                gl.viewport(0, 0, bufferW, bufferH);
            } else if (ctx2d) {
                var cols = Math.ceil(width / cellCssW);
                var rows = Math.ceil(height / cellCssH);
                if (!sampleCanvas) {
                    sampleCanvas = document.createElement('canvas');
                    sampleCtx = sampleCanvas.getContext('2d', { willReadFrequently: true });
                }
                sampleCanvas.width = Math.max(1, cols);
                sampleCanvas.height = Math.max(1, rows);
                // Draw in CSS pixels; the transform keeps the 2D fallback
                // crisp on HiDPI screens and within the pixel budget.
                ctx2d.setTransform(bufferW / width, 0, 0, bufferH / height, 0, 0);
                ctx2d.font = Math.round(cellCssH * 0.92) + 'px "Courier New", monospace';
                ctx2d.textAlign = 'center';
                ctx2d.textBaseline = 'middle';
            }

            if (hasFrame) draw();
        }

        // ── WebGL renderer ────────────────────────────────────────────

        var VERTEX_SHADER = [
            'attribute vec2 a_pos;',
            'void main() {',
            '    gl_Position = vec4(a_pos, 0.0, 1.0);',
            '}'
        ].join('\n');

        var FRAGMENT_SHADER = [
            'precision highp float;',
            'uniform sampler2D u_video;',
            'uniform sampler2D u_atlas;',
            'uniform vec2 u_res;',
            'uniform vec2 u_cell;',
            'uniform float u_count;',
            'uniform float u_ratio;',
            'uniform float u_top;',
            'uniform float u_gamma;',
            'uniform float u_sat;',
            'uniform float u_gain;',
            'void main() {',
            '    vec2 cell = floor(gl_FragCoord.xy / u_cell);',
            '    vec2 center = (cell + 0.5) * u_cell;',
            '    vec2 st = vec2(center.x / u_res.x, 1.0 - center.y / u_res.y);',
            '    float stage = u_res.x / u_res.y;',
            '    vec2 uv;',
            '    if (stage > u_ratio) {',
            '        uv = vec2(st.x, u_top + st.y * (u_ratio / stage));',
            '    } else {',
            '        uv = vec2(0.5 + (st.x - 0.5) * (stage / u_ratio), st.y);',
            '    }',
            '    uv = clamp(uv, vec2(0.001), vec2(0.999));',
            '    vec3 col = texture2D(u_video, uv).rgb;',
            '    float lum = dot(col, vec3(0.2126, 0.7152, 0.0722));',
            '    float level = pow(clamp(lum, 0.0, 1.0), u_gamma);',
            '    vec3 tint = mix(vec3(lum), col, u_sat) * u_gain + 0.012;',
            '    float glyph = min(floor(level * u_count), u_count - 1.0);',
            '    vec2 local = fract(gl_FragCoord.xy / u_cell);',
            '    vec2 atlasUv = vec2(',
            '        (glyph + clamp(local.x, 0.02, 0.98)) / u_count,',
            '        1.0 - clamp(local.y, 0.02, 0.98)',
            '    );',
            '    float coverage = texture2D(u_atlas, atlasUv).a;',
            '    gl_FragColor = vec4(tint * coverage, coverage);',
            '}'
        ].join('\n');

        function compile(type, source) {
            var shader = gl.createShader(type);
            gl.shaderSource(shader, source);
            gl.compileShader(shader);
            if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
                if (window.console) console.warn('socials ascii shader:', gl.getShaderInfoLog(shader));
                gl.deleteShader(shader);
                return null;
            }
            return shader;
        }

        function initGL() {
            var options = {
                // Transparent glyphs: the page shows between them and the
                // bloom canvas behind this one can glow through.
                alpha: true,
                antialias: false,
                depth: false,
                stencil: false,
                premultipliedAlpha: true,
                preserveDrawingBuffer: false,
                powerPreference: 'high-performance'
            };
            gl = canvas.getContext('webgl', options) ||
                canvas.getContext('experimental-webgl', options);
            if (!gl) return false;

            var vertex = compile(gl.VERTEX_SHADER, VERTEX_SHADER);
            var fragment = compile(gl.FRAGMENT_SHADER, FRAGMENT_SHADER);
            if (!vertex || !fragment) return false;

            program = gl.createProgram();
            gl.attachShader(program, vertex);
            gl.attachShader(program, fragment);
            gl.linkProgram(program);
            if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
                if (window.console) console.warn('socials ascii link:', gl.getProgramInfoLog(program));
                return false;
            }

            quad = gl.createBuffer();
            gl.bindBuffer(gl.ARRAY_BUFFER, quad);
            gl.bufferData(
                gl.ARRAY_BUFFER,
                new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
                gl.STATIC_DRAW
            );

            ['u_video', 'u_atlas', 'u_res', 'u_cell', 'u_count', 'u_ratio', 'u_top', 'u_gamma', 'u_sat', 'u_gain']
                .forEach(function (name) {
                    uniforms[name] = gl.getUniformLocation(program, name);
                });

            positionAttrib = gl.getAttribLocation(program, 'a_pos');
            gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
            gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
            gl.disable(gl.DEPTH_TEST);
            gl.disable(gl.CULL_FACE);
            gl.enable(gl.BLEND);
            gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

            videoTexture = gl.createTexture();
            gl.bindTexture(gl.TEXTURE_2D, videoTexture);
            gl.texImage2D(
                gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE,
                new Uint8Array([6, 8, 10, 255])
            );
            setTextureParams();

            atlasTexture = buildAtlas();
            return !!atlasTexture;
        }

        function setTextureParams() {
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        }

        function buildAtlas() {
            var count = RAMP.length;
            var canvasEl = document.createElement('canvas');
            canvasEl.width = count * ATLAS_TILE_W;
            canvasEl.height = ATLAS_TILE_H;
            var context = canvasEl.getContext('2d');
            context.clearRect(0, 0, canvasEl.width, canvasEl.height);
            context.fillStyle = '#ffffff';
            context.textAlign = 'center';
            context.textBaseline = 'middle';
            context.font = '700 ' + Math.round(ATLAS_TILE_H * 0.98) +
                'px ui-monospace, "Cascadia Mono", Consolas, "Courier New", monospace';
            for (var index = 0; index < count; index += 1) {
                context.fillText(
                    RAMP.charAt(index),
                    index * ATLAS_TILE_W + ATLAS_TILE_W / 2,
                    ATLAS_TILE_H * 0.53
                );
            }
            var texture = gl.createTexture();
            gl.bindTexture(gl.TEXTURE_2D, texture);
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, canvasEl);
            setTextureParams();
            debugAtlas = canvasEl;
            return texture;
        }

        function drawGL() {
            gl.viewport(0, 0, bufferW, bufferH);
            gl.clearColor(0, 0, 0, 0);
            gl.clear(gl.COLOR_BUFFER_BIT);
            gl.useProgram(program);

            gl.bindBuffer(gl.ARRAY_BUFFER, quad);
            gl.enableVertexAttribArray(positionAttrib);
            gl.vertexAttribPointer(positionAttrib, 2, gl.FLOAT, false, 0, 0);

            gl.activeTexture(gl.TEXTURE0);
            gl.bindTexture(gl.TEXTURE_2D, videoTexture);
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);
            gl.uniform1i(uniforms.u_video, 0);

            gl.activeTexture(gl.TEXTURE1);
            gl.bindTexture(gl.TEXTURE_2D, atlasTexture);
            gl.uniform1i(uniforms.u_atlas, 1);

            gl.uniform2f(uniforms.u_res, bufferW, bufferH);
            gl.uniform2f(uniforms.u_cell, cellCssW * pxScale, cellCssH * pxScale);
            gl.uniform1f(uniforms.u_count, RAMP.length);
            gl.uniform1f(uniforms.u_ratio, video.videoWidth / video.videoHeight);
            gl.uniform1f(uniforms.u_top, VIDEO_TOP);
            gl.uniform1f(uniforms.u_gamma, 1.55);
            gl.uniform1f(uniforms.u_sat, 1.5);
            gl.uniform1f(uniforms.u_gain, 1.6);

            gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        }

        // ── 2D fallback ───────────────────────────────────────────────

        function draw2D() {
            var cols = sampleCanvas.width;
            var rows = sampleCanvas.height;
            var vw = video.videoWidth;
            var vh = video.videoHeight;

            var stageRatio = width / height;
            var videoRatio = vw / vh;
            var sw, sh, sx, sy;
            if (stageRatio > videoRatio) {
                sw = vw;
                sh = vh * (videoRatio / stageRatio);
                sx = 0;
                sy = vh * VIDEO_TOP;
            } else {
                sw = vw * (stageRatio / videoRatio);
                sh = vh;
                sx = (vw - sw) / 2;
                sy = 0;
            }
            sy = clamp(sy, 0, Math.max(0, vh - sh));

            sampleCtx.drawImage(video, sx, sy, sw, sh, 0, 0, cols, rows);
            var data = sampleCtx.getImageData(0, 0, cols, rows).data;

            ctx2d.clearRect(0, 0, width, height);
            ctx2d.font = Math.round(cellCssH * 0.92) + 'px "Courier New", monospace';
            ctx2d.textAlign = 'center';
            ctx2d.textBaseline = 'middle';

            for (var y = 0; y < rows; y += 1) {
                for (var x = 0; x < cols; x += 1) {
                    var offset = (y * cols + x) * 4;
                    var red = data[offset];
                    var green = data[offset + 1];
                    var blue = data[offset + 2];
                    var lum = (red * 0.2126 + green * 0.7152 + blue * 0.0722) / 255;
                    if (lum < 0.035) continue;
                    var level = Math.pow(lum, 1.55);
                    var glyph = RAMP.charAt(Math.min(RAMP.length - 1, Math.floor(level * RAMP.length)));
                    if (glyph === ' ') continue;
                    var key = ((red >> 3) << 10) | ((green >> 3) << 5) | (blue >> 3);
                    var colour = palette[key];
                    if (!colour) {
                        // Match the WebGL shader's saturation and gain.
                        var tint = function (channel) {
                            var value = (((channel / 255 - lum) * 1.5 + lum) * 1.6 + 0.012) * 255;
                            return Math.max(0, Math.min(255, Math.round(value)));
                        };
                        colour = 'rgb(' + tint((red >> 3) << 3) + ',' +
                            tint((green >> 3) << 3) + ',' + tint((blue >> 3) << 3) + ')';
                        palette[key] = colour;
                    }
                    ctx2d.fillStyle = colour;
                    ctx2d.fillText(
                        glyph,
                        x * cellCssW + cellCssW / 2,
                        y * cellCssH + cellCssH / 2
                    );
                }
            }
        }

        // ── Frame loop ────────────────────────────────────────────────

        function draw() {
            if (!video.videoWidth || !video.videoHeight) return;
            if (!bufferW || !bufferH) return;
            try {
                if (gl) drawGL();
                else if (ctx2d) draw2D();
            } catch (error) {
                if (window.console) console.warn('socials ascii:', error);
                return;
            }
            hasFrame = true;
            if (!root.classList.contains('ss-ready')) root.classList.add('ss-ready');

            if (bloomCtx) {
                bloomCtx.clearRect(0, 0, bloomCanvas.width, bloomCanvas.height);
                bloomCtx.drawImage(canvas, 0, 0, bloomCanvas.width, bloomCanvas.height);
            }
        }

        function tick(now) {
            if (!running) return;
            raf = window.requestAnimationFrame(tick);
            if (!visible || document.hidden) return;
            if (video.readyState < 2) return;
            if (video.currentTime === lastTime && lastDraw !== 0) return;
            var interval = gl ? 28 : 72;
            if (now - lastDraw < interval) return;
            lastTime = video.currentTime;
            lastDraw = now;
            draw();
        }

        function startLoop() {
            if (running || staticMode) return;
            running = true;
            lastTime = -1;
            raf = window.requestAnimationFrame(tick);
        }

        function stopLoop() {
            running = false;
            if (raf) window.cancelAnimationFrame(raf);
            raf = 0;
        }

        // If WebGL is on the canvas but the program failed to build, the canvas
        // is burned: a 2D context can never be attached to it. Swap in a fresh
        // canvas for the fallback renderer.
        function useCanvasFallback() {
            if (gl) {
                var replacement = document.createElement('canvas');
                replacement.className = canvas.className;
                canvas.parentNode.replaceChild(replacement, canvas);
                canvas = replacement;
            }
            gl = null;
            ctx2d = canvas.getContext('2d', { alpha: true });
            return !!ctx2d;
        }

        function show(value) {
            if (value === visible) return;
            visible = value;
            activeStages += value ? 1 : -1;
            if (document.body) {
                document.body.classList.toggle('ss-on-screen', activeStages > 0);
            }
            if (value) {
                setEntered();
                loadVideo();
                size();
                if (staticMode) {
                    if (video.readyState >= 2) seekStaticFrame();
                    else drawWhenReady();
                } else {
                    play();
                    startLoop();
                }
            } else {
                stopLoop();
                if (started) {
                    video.pause();
                }
            }
        }

        // ── Wiring ────────────────────────────────────────────────────

        try {
            if (!initGL()) {
                if (!useCanvasFallback()) return null;
            }
        } catch (error) {
            if (!useCanvasFallback()) return null;
        }

        video.addEventListener('loadeddata', function () {
            if (!hasFrame) draw();
        });
        video.addEventListener('error', function () {
            if (window.console) console.warn('socials ascii: could not load', src);
        });

        var resizeObserver = null;
        var intersectionObserver = null;

        if (typeof ResizeObserver === 'function') {
            resizeObserver = new ResizeObserver(scheduleSize);
            resizeObserver.observe(root);
        } else {
            window.addEventListener('resize', scheduleSize);
        }

        if (typeof IntersectionObserver === 'function') {
            intersectionObserver = new IntersectionObserver(function (entries) {
                var entry = entries[entries.length - 1];
                show(entry.isIntersecting && entry.intersectionRatio > 0.05);
            }, { threshold: [0, 0.05, 0.25, 0.5] });
            intersectionObserver.observe(root);
        } else {
            show(true);
        }

        // A stage that is already on screen when the script runs (the standalone
        // page) starts before the first paint, so the glass does not flash in
        // its final position and then jump down to animate.
        var initial = root.getBoundingClientRect();
        if (initial.width > 1 && initial.height > 1 &&
            initial.top < window.innerHeight && initial.bottom > 0) {
            show(true);
        }

        document.addEventListener('visibilitychange', function () {
            if (!started) return;
            if (document.hidden) {
                stopLoop();
                video.pause();
            } else if (visible && !staticMode) {
                play();
                startLoop();
            }
        });

        if (typeof reducedQuery.addEventListener === 'function') {
            reducedQuery.addEventListener('change', function () {
                staticMode = reducedQuery.matches;
                if (staticMode) {
                    stopLoop();
                    video.pause();
                    if (video.readyState >= 2) seekStaticFrame();
                } else if (visible) {
                    play();
                    startLoop();
                }
            });
        }

        return {
            root: root,
            get mode() { return gl ? 'webgl' : 'canvas2d'; },
            get visible() { return visible; },
            get running() { return running; },
            get atlas() { return debugAtlas; },
            setCell: function (value) {
                cellOverride = value > 0 ? value : 0;
                size();
            },
            redraw: draw
        };
    }
}());
