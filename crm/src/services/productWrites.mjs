const actions = {
  create: 'Novo item adicionado em produtos',
  update: 'Item atualizado em produtos',
  delete: 'Item deletado de produtos',
};

export function createProductWriter({ doc, serverTimestamp, writeBatch }) {
  return function commitProductChange(product, logs, operation, data, email, details) {
    const batch = writeBatch(product.firestore);
    if (operation === 'create') batch.set(product, data);
    else if (operation === 'update') batch.update(product, data);
    else if (operation === 'delete') batch.delete(product);
    else throw new Error('Operação de produto inválida.');

    batch.set(doc(logs), {
      action: actions[operation],
      details,
      userEmail: email || 'N/A',
      timestamp: serverTimestamp(),
      productId: product.id,
    });
    return batch.commit();
  };
}
