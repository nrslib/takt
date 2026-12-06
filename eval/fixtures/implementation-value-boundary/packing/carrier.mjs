export function createCarrier({ dispatch, getSettings }) {
  return {
    send(kind, payload) {
      const { box = 'standard', weightUnit = 'kg' } = getSettings();
      return dispatch({ kind, payload, box, weightUnit });
    },
  };
}
