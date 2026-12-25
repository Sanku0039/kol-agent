import React from 'react';
import {expect,test,vi} from 'vitest';
import {fireEvent,render,screen} from '@testing-library/react';
import {PaymentDesk} from './PaymentDesk';

test('resolving a difference uses the selected placement and verified accounting treatment',()=>{
  const act=vi.fn();
  const data={goal:'growth',placements:[{id:'selected',name:'Example',goal:'growth',signed_at:'2026-01-01'}],
    payments:[{id:1,state:'pending',reason:'amount',related:'selected',cents:3000,suspense:1000,minor:3000,reference:'TEST'}]};
  render(<PaymentDesk data={data} t={(zh,en)=>en} act={act}/>);
  fireEvent.change(screen.getByLabelText('Treatment'),{target:{value:'replace'}});
  fireEvent.change(screen.getByPlaceholderText('Review evidence'),{target:{value:'Receipt verified'}});
  fireEvent.click(screen.getByText('Confirm reconciliation'));
  expect(act).toHaveBeenCalledWith({action:'payment_resolve',id:1,placement_id:'selected',decision:'replace',note:'Receipt verified'});
});
