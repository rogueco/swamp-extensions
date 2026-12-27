import { resolve } from "node:path";

// Source controllers use skills/. Swamp installs skills into the enrolled tool's directory.
const locations = ["skills", ".claude/skills", ".agents/skills", ".kiro/skills", ".cursor/skills"];

export async function skillsDir(root: string, required = true) {
  const base = await Deno.realPath(root);
  for (const path of locations) {
    const dir = resolve(base, path);
    try {
      const runner = dir + "/formal-model/budget.py";
      if (!(await Deno.lstat(runner)).isFile || await Deno.realPath(runner) !== runner) {
        throw Error("Refusing redirected Factory Kit skills");
      }
      return dir;
    } catch (e) {
      if (!(e instanceof Deno.errors.NotFound)) throw e;
    }
  }
  if (required) {
    throw Error(
      "Factory Kit skills missing from the controller. Check the installation and enrolled tools.",
    );
  }
  return resolve(base, "skills");
}

export async function checkedHelper(skills: string, rel: string) {
  const path = resolve(skills, rel);
  if (
    !path.startsWith(skills + "/") || !(await Deno.lstat(path)).isFile ||
    await Deno.realPath(path) !== path
  ) {
    throw Error("Refusing redirected Factory Kit helper");
  }
  return path;
}
