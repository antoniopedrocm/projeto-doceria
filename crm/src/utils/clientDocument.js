export const clientDocumentDigits = (value) => String(value ?? '').replace(/\D/g, '');

export const normalizeClientDocumentInput = (value) => clientDocumentDigits(value).slice(0, 14);

export const isValidClientDocument = (value) => {
  const length = clientDocumentDigits(value).length;
  return length === 0 || length === 11 || length === 14;
};

export const getClientDocumentForForm = (client = {}) => normalizeClientDocumentInput(
  client.cpf || client.documento || client.cpfCnpj || ''
);

export const buildClientDocumentFields = (formData = {}) => {
  const document = clientDocumentDigits(formData.cpf ?? formData.documento ?? formData.cpfCnpj);
  return {
    cpf: document,
    documento: document,
    ...(Object.prototype.hasOwnProperty.call(formData, 'cpfCnpj') ? { cpfCnpj: document } : {}),
  };
};
