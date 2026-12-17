/* eslint-disable testing-library/no-unnecessary-act -- These tests use the React DOM directly. */
import React, {act} from 'react';
import {createRoot} from 'react-dom/client';
import {Simulate} from 'react-dom/test-utils';
import {httpsCallable} from 'firebase/functions';
import OnlinePaymentProvider from './OnlinePaymentProvider';

jest.mock('firebase/functions',()=>({httpsCallable:jest.fn()}));
global.IS_REACT_ACT_ENVIRONMENT=true;
let container, root;
beforeEach(()=>{
  container=document.createElement('div');
  document.body.appendChild(container);
  root=createRoot(container);
});
afterEach(()=>{
  act(()=>root.unmount());
  container.remove();
  jest.clearAllMocks();
});
const functions={};
const current={supported:true,provider:'infinitepay',version:5,environment:'test'};

test('missing credentials preserve InfinitePay and disable Mercado Pago',async()=>{
  httpsCallable.mockReturnValue(async()=>({data:{...current,state:'NOT_CONFIGURED'}}));
  await act(async()=>root.render(<OnlinePaymentProvider functions={functions} storeId="matriz"/>));
  const select=container.querySelector('select');
  expect(select.value).toBe('infinitepay');
  expect(select.options[1].disabled).toBe(true);
  expect(container.textContent).toContain('Secret ausente');
});

test('changing provider calls only the authorized store with the read version',async()=>{
  const save=jest.fn().mockResolvedValue({data:{provider:'mercadopago',version:6}});
  httpsCallable.mockImplementation((_,name)=>name==='onlinePaymentProviderSave'?save:async()=>({
    data:{...current,state:'READY',capabilities:{pix:false,cards:true}},
  }));
  await act(async()=>root.render(<OnlinePaymentProvider functions={functions} storeId="garavelo"/>));
  const select=container.querySelector('select');
  act(()=>Simulate.change(select,{target:{value:'mercadopago'}}));
  await act(async()=>container.querySelector('form').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true})));
  expect(save).toHaveBeenCalledWith({storeId:'garavelo',provider:'mercadopago',expectedVersion:5});
  expect(container.querySelector('strong').textContent).toBe('Mercado Pago');
  expect(container.textContent).toContain('Pix indisponível');
});
