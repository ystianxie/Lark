export function activate(context) {
  return {
    async execute(name, payload = {}) {
      if (name !== "convert") throw new Error(`未知操作：${name}`);
      const response = await context.api.runPython("convert", { text: payload.text ?? "" });
      if (!response.ok) throw new Error(response.error);
      return response.result;
    },
  };
}
