import {
  buildClientDocumentFields,
  getClientDocumentForForm,
  isValidClientDocument,
  normalizeClientDocumentInput,
} from './clientDocument';

test('aceita CPF de 11 dígitos e mantém o campo opcional em DEV', () => {
  expect(normalizeClientDocumentInput('123.456.789-00')).toBe('12345678900');
  expect(isValidClientDocument('12345678900')).toBe(true);
  expect(isValidClientDocument('')).toBe(true);
});

test('colagem de CNPJ pontuado preserva os 14 dígitos', () => {
  expect(normalizeClientDocumentInput('12.345.678/0001-90')).toBe('12345678000190');
  expect(isValidClientDocument('12345678000190')).toBe(true);
  expect(normalizeClientDocumentInput('123456789012345')).toBe('12345678901234');
});

test.each(['1', '1234567890', '123456789012', '1234567890123'])(
  'rejeita documento incompleto: %s',
  (value) => expect(isValidClientDocument(value)).toBe(false)
);

test('reabre CPF antigo formatado e salva nos campos existentes só com números', () => {
  const oldClient = { cpf: '123.456.789-00', documento: '123.456.789-00' };
  const document = getClientDocumentForForm(oldClient);
  expect(document).toBe('12345678900');
  expect(buildClientDocumentFields({ ...oldClient, cpf: document, documento: document })).toEqual({
    cpf: '12345678900',
    documento: '12345678900',
  });
});

test('preserva cpfCnpj legado apenas quando o cliente já possui esse campo', () => {
  const oldClient = { cpfCnpj: '12.345.678/0001-90' };
  const document = getClientDocumentForForm(oldClient);
  expect(buildClientDocumentFields({ ...oldClient, cpf: document, documento: document })).toEqual({
    cpf: '12345678000190',
    documento: '12345678000190',
    cpfCnpj: '12345678000190',
  });
  expect(buildClientDocumentFields({ ...oldClient, cpf: '', documento: '' })).toEqual({
    cpf: '',
    documento: '',
    cpfCnpj: '',
  });
});
