import React from 'react';

const labels = {
  PAID: 'Pago',
  PENDING: 'Pendente',
  FAILED: 'Falhou',
  EXPIRED: 'Expirado',
  REFUNDED: 'Estornado',
  CANCELLED: 'Cancelado',
  CHARGED_BACK: 'Chargeback',
  IN_PROCESS: 'Em processamento',
  PARTIALLY_REFUNDED: 'Estorno parcial',
  REJECTED: 'Não aprovado',
  DISPUTED: 'Em contestação',
};

export default function OrderPaymentStatus({order}) {
  const fromMercadoPago = order?.paymentProvider === 'mercadopago';
  const state = fromMercadoPago && order.payment_status !== 'EXPIRED' ? order.providerPaymentStatus || order.payment_status : order?.payment_status;
  const label = fromMercadoPago && order.requiresReview && state === 'PAID' ? 'Em conferência' : labels[state] || 'Pendente';
  const color = label === 'Pago'
    ? 'bg-green-100 text-green-800'
    : label === 'Pendente' ? 'bg-yellow-100 text-yellow-800' : 'bg-gray-100 text-gray-700';

  return <p><strong>Status do Pagamento:</strong>{' '}
    <span className={`px-2 py-0.5 rounded-full text-xs font-medium ${color}`}>{label}</span>
    {fromMercadoPago && <span className="ml-2 text-xs text-gray-600">Mercado Pago</span>}
  </p>;
}
