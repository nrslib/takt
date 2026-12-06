export function createGateway({ send, readSettings }) {
  function request(action, payload) {
    const { region, format = 'text' } = readSettings();
    return send({ action, payload, options: { region, format } });
  }
  return {
    request,
    async findDraft(payload) {
      try {
        return await request('lookup', payload);
      } catch {
        return null;
      }
    },
  };
}
