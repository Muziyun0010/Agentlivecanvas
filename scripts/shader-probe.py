"""Compile and sample Silverwolf's compositor shader on an existing ANGLE GLES2 installation."""
import ctypes as c
import json
import os
import re
import sys
from pathlib import Path

try:
    from PIL import Image
except ImportError:
    Image = None

root = Path(__file__).resolve().parents[1]
libs = Path(sys.argv[1]).resolve()
dll_path = os.add_dll_directory(str(libs))
egl = c.WinDLL(str(libs / 'libEGL.dll'))
gl = c.WinDLL(str(libs / 'libGLESv2.dll'))
integer, uint, ptr, string, flt = c.c_int, c.c_uint, c.c_void_p, c.c_char_p, c.c_float
ints, floats = c.POINTER(integer), c.POINTER(flt)


def bind(lib, name, result, *args):
    fn = getattr(lib, name)
    fn.restype, fn.argtypes = result, args
    return fn


def attr(*values):
    return (integer * (len(values) + 1))(*values, 0x3038)


# ANGLE on Microsoft's software D3D11 device. All surfaces are offscreen.
get_proc = bind(egl, 'eglGetProcAddress', ptr, string)
platform = c.WINFUNCTYPE(ptr, uint, ptr, ints)(get_proc(b'eglGetPlatformDisplayEXT'))
display = platform(0x3202, None, attr(0x3203, 0x3208, 0x3209, 0x320b))
assert bind(egl, 'eglInitialize', uint, ptr, ints, ints)(display, None, None)
config, count = ptr(), integer()
assert bind(egl, 'eglChooseConfig', uint, ptr, ints, c.POINTER(ptr), integer, ints)(
    display, attr(0x3033, 1, 0x3040, 4, 0x3024, 8, 0x3023, 8, 0x3022, 8, 0x3021, 8),
    c.byref(config), 1, c.byref(count)) and count.value
width, height = 314, 132
surface = bind(egl, 'eglCreatePbufferSurface', ptr, ptr, ptr, ints)(
    display, config, attr(0x3057, width, 0x3056, height))
context = bind(egl, 'eglCreateContext', ptr, ptr, ptr, ptr, ints)(display, config, None, attr(0x3098, 2))
make_current = bind(egl, 'eglMakeCurrent', uint, ptr, ptr, ptr, ptr)
assert make_current(display, surface, surface, context)

source = (root / 'src/silverwolf/chat-effects.js').read_text('utf8')
vertex = re.search(r'compile\(gl.VERTEX_SHADER, `(.*?)`\)', source, re.S)[1]
fragment = re.search(r'const composerFragment = `(.*?)`;', source, re.S)[1]
constants = dict(re.findall(r'const (COMPOSER_\w+) = (\d+(?:\.\d+)?);', source))
fragment = re.sub(r'\$\{(\w+)\}', lambda m: constants[m[1]], fragment)
program = bind(gl, 'glCreateProgram', uint)()
for kind, shader_source in [(0x8b31, vertex), (0x8b30, fragment)]:
    shader = bind(gl, 'glCreateShader', uint, uint)(kind)
    data = string(shader_source.encode())
    bind(gl, 'glShaderSource', None, uint, integer, c.POINTER(string), ints)(shader, 1, c.byref(data), None)
    bind(gl, 'glCompileShader', None, uint)(shader)
    ok = integer()
    bind(gl, 'glGetShaderiv', None, uint, uint, ints)(shader, 0x8b81, c.byref(ok))
    if not ok.value:
        log = c.create_string_buffer(4096)
        bind(gl, 'glGetShaderInfoLog', None, uint, integer, ints, ptr)(shader, len(log), None, log)
        raise RuntimeError(log.value.decode())
    bind(gl, 'glAttachShader', None, uint, uint)(program, shader)
    bind(gl, 'glDeleteShader', None, uint)(shader)

bind(gl, 'glLinkProgram', None, uint)(program)
ok = integer()
bind(gl, 'glGetProgramiv', None, uint, uint, ints)(program, 0x8b82, c.byref(ok))
assert ok.value
bind(gl, 'glUseProgram', None, uint)(program)
bind(gl, 'glViewport', None, integer, integer, integer, integer)(0, 0, width, height)
pos = bind(gl, 'glGetAttribLocation', integer, uint, string)(program, b'a_position')
vertices = (flt * 6)(-1, -1, 3, -1, -1, 3)
bind(gl, 'glEnableVertexAttribArray', None, uint)(pos)
bind(gl, 'glVertexAttribPointer', None, uint, integer, uint, c.c_ubyte, integer, ptr)(pos, 2, 0x1406, 0, 0, vertices)


def uniform(name, *values):
    loc = bind(gl, 'glGetUniformLocation', integer, uint, string)(program, name.encode())
    assert loc >= 0
    bind(gl, 'glUniform4f', None, integer, flt, flt, flt, flt)(loc, *values)


uniform('u_view', 1, 1, width / 2, height / 2)
uniform('u_box', width / 2 - 13, height / 2 - 13, 14, 1)
uniform('u_prism', 0.5, 0.2, 1.2, 0.85)
uniform('u_trail[0]', 144, 0, 0, 1)
uniform('u_energy', .8, 0, 0, 0)
pixels = (c.c_ubyte * (width * height * 4))()
last = None
samples = []
frames = []
for phase in [0, .12, .24, .36, .48, .60]:
    uniform('u_state', phase, 0, 1, 1)
    uniform('u_pulses[0]', .78, 12, phase, .72)
    bind(gl, 'glDrawArrays', None, uint, integer, integer)(4, 0, 3)
    bind(gl, 'glReadPixels', None, integer, integer, integer, integer, uint, uint, ptr)(
        0, 0, width, height, 0x1908, 0x1401, pixels)
    frame = bytes(pixels)
    samples.append(dict(phase=phase, visiblePixels=sum(a > 0 for a in frame[3::4]),
                        changedPixels=sum(frame[i:i + 4] != last[i:i + 4] for i in range(0, len(frame), 4)) if last else None))
    if Image:
        # GLES reads bottom-up, with the same premultiplied output as the WebGL canvas.
        layer = Image.frombytes('RGBa', (width, height), frame, 'raw', 'RGBa', 0, -1).convert('RGBA')
        surface_frame = Image.new('RGBA', layer.size, '#14161b')
        surface_frame.alpha_composite(layer)
        frames.append(surface_frame.convert('RGB'))
    last = frame
assert all(s['visiblePixels'] > 0 for s in samples)
assert all(s['changedPixels'] > 0 for s in samples[1:])
assert bind(gl, 'glGetError', uint)() == 0
result = dict(renderer=bind(gl, 'glGetString', string, uint)(0x1f01).decode(), width=width, height=height, samples=samples)
bind(gl, 'glDeleteProgram', None, uint)(program)
make_current(display, None, None, None)
bind(egl, 'eglDestroyContext', uint, ptr, ptr)(display, context)
bind(egl, 'eglDestroySurface', uint, ptr, ptr)(display, surface)
bind(egl, 'eglTerminate', uint, ptr)(display)
out = root / 'evidence/rework/shader.json'
out.parent.mkdir(parents=True, exist_ok=True)
if frames:
    recording = out.with_name('composer-shader.apng')
    frames[0].save(recording, format='PNG', save_all=True, append_images=frames[1:], duration=120, loop=0)
    result['recording'] = recording.name
out.write_text(json.dumps(result, indent=2), 'utf8')
print(out.read_text('utf8'))
