// Load only the factory's pinned plugins. Project ESLint configs can execute code.
const path = require("node:path");
const load = require("node:module").createRequire(path.resolve(process.argv[2], "package.json"));
const { ESLint } = load("eslint");
const vue = load("eslint-plugin-vue");
const a11y = load("eslint-plugin-vuejs-accessibility");
const ts = load("typescript-eslint");
const fs = require("node:fs");
const project = ["tsconfig.app.json", "tsconfig.json"].find(p => fs.existsSync(p));
const parserOptions = {
  extraFileExtensions: [".vue"], tsconfigRootDir: process.cwd(), project: project || false,
};
const rules = {
  "no-debugger": "error", "no-unreachable": "error", "no-dupe-keys": "error",
  "no-constant-binary-expression": "error", "no-restricted-imports": ["error", {
    patterns: [{group: ["**/views/**", "**/components/**"], message: "Keep store logic independent of the UI."}]
  }],
  ...(project && {"@typescript-eslint/no-floating-promises": "warn",
    "@typescript-eslint/no-misused-promises": "warn"}),
};
const lint = new ESLint({
  overrideConfigFile: true, allowInlineConfig: false,
  overrideConfig: [
    {files: ["**/*.{ts,vue}"], plugins: {"@typescript-eslint":ts.plugin},
      languageOptions: {parser:ts.parser, parserOptions}, rules: {...rules, "no-restricted-imports":"off"}},
    {files: ["**/stores/**/*.ts"], rules: {"no-restricted-imports":rules["no-restricted-imports"]}},
    {files:["**/*.vue"], plugins:{vue,"vuejs-accessibility":a11y},
      languageOptions:{parser:load("vue-eslint-parser"), parserOptions:{...parserOptions,parser:ts.parser}},
      rules:{
        "vue/no-duplicate-attributes":"error", "vue/no-mutating-props":"error", "vue/require-v-for-key":"error",
        "vue/no-side-effects-in-computed-properties":"error","vue/no-v-html":"warn",
        "vuejs-accessibility/alt-text":"warn", "vuejs-accessibility/form-control-has-label":"warn",
        "vuejs-accessibility/click-events-have-key-events":"warn"
      }},
  ]
});
lint.lintFiles(JSON.parse(fs.readFileSync(0,"utf8"))).then(results => {
  const rows = [];
  for (const file of results) for (const msg of file.messages) {
    if (!msg.ruleId || msg.fatal) throw Error(msg.message);
    rows.push([path.relative(process.cwd(),file.filePath),msg.line,msg.ruleId]);
  }
  console.log(JSON.stringify(rows));
}).catch(error=>{console.error(error.message);process.exitCode=2});
