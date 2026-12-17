import React, {useEffect, useState} from 'react';
import {httpsCallable} from 'firebase/functions';

const labels = {infinitepay:'InfinitePay', mercadopago:'Mercado Pago'};
const statusLabels = {
  READY:'Pronto para testes', NOT_CONFIGURED:'Não configurado (Secret ausente)',
  INCOMPLETE:'Configuração incompleta', ERROR:'Erro de configuração', UNAVAILABLE:'Indisponível',
};

export default function OnlinePaymentProvider({functions, storeId}) {
  const [record, setRecord] = useState(null);
  const [provider, setProvider] = useState('infinitepay');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');

  useEffect(() => {
    let active = true;
    if (!storeId) return undefined;
    httpsCallable(functions, 'onlinePaymentProviderGet')({storeId})
      .then(({data}) => {if (active) {setRecord(data); setProvider(data.provider);}})
      .catch(() => {if (active) setMessage('Não foi possível consultar o provedor online desta loja.');});
    return () => {active = false;};
  }, [functions, storeId]);

  async function save(event) {
    event.preventDefault();
    setBusy(true);
    setMessage('');
    try {
      const {data} = await httpsCallable(functions, 'onlinePaymentProviderSave')({storeId, provider, expectedVersion:record.version});
      setRecord(current => ({...current,...data}));
      setMessage('Provedor atualizado para os próximos pedidos.');
    } catch (error) {
      setMessage(error.message || 'Não foi possível atualizar o provedor.');
    } finally {
      setBusy(false);
    }
  }

  if (!storeId || (record && !record.supported)) return null;
  return <section className="bg-white rounded-xl p-6 space-y-4" aria-label="Provedor online">
    <h2 className="text-xl font-bold">Provedor online</h2>
    {message && <p role="status">{message}</p>}
    {record && <form className="space-y-3" onSubmit={save}>
      <p>Ativo nesta loja: <strong>{labels[record.provider] || 'Indisponível'}</strong></p>
      <label className="block">
        Provedor dos novos pedidos
        <select className="block border rounded p-2" value={provider} disabled={busy} onChange={event=>setProvider(event.target.value)}>
          <option value="infinitepay">InfinitePay</option>
          <option value="mercadopago" disabled={record.state!=='READY'}>Mercado Pago</option>
        </select>
      </label>
      <p>Mercado Pago · Ambiente de teste · {statusLabels[record.state]}</p>
      <p className="text-sm">Checkout para clientes autenticados. As condições de parcelamento dependem da conta.</p>
      {record.capabilities && <p className="text-sm">API de teste · Pix {record.capabilities.pix?'listado':'indisponível'} · cartões {record.capabilities.cards?'listados':'indisponíveis'}</p>}
      {record.verifiedAt && <p className="text-sm">Última verificação técnica: {new Date(record.verifiedAt).toLocaleString('pt-BR')}</p>}
      <button className="rounded bg-pink-700 text-white px-4 py-2 disabled:opacity-50"
        disabled={busy || provider===record.provider}>Salvar provedor</button>
    </form>}
  </section>;
}
