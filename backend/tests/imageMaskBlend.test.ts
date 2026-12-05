import { expect, test } from "bun:test";
import { join } from "node:path";

test("image worker preserves soft alpha and applies dilation before blur", async () => {
  const script = `import importlib.util,sys,types\nclass Filter:\n @staticmethod\n def MaxFilter(size): return ('max',size)\n @staticmethod\n def GaussianBlur(radius): return ('blur',radius)\npil=types.ModuleType('PIL'); pil.ImageFilter=Filter; sys.modules['PIL']=pil\nspec=importlib.util.spec_from_file_location('mask_blend','src/images/mask_blend.py'); m=importlib.util.module_from_spec(spec); spec.loader.exec_module(m)\nclass Alpha:\n def __init__(self): self.calls=[]\n def filter(self,op): self.calls.append(op); return self\na=Alpha(); assert m.feather_alpha(a,4) is a; assert a.calls==[('max',9),('blur',4)]\nworker=open('src/images/mflux_worker.py').read(); assert 'mask = mask.point(lambda v: 255 if v > 127 else 0)' not in worker; assert 'alpha = feather_alpha(alpha, feather)' in worker\n`;
  const proc = Bun.spawn(["python3", "-c", script], { cwd: join(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  expect(code, `${stdout}${stderr}`).toBe(0);
});
