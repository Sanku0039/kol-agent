import React from 'react';
import {test,expect,vi,afterEach} from 'vitest';
import {render,fireEvent,screen,cleanup,waitFor} from '@testing-library/react';
import ContactPreferences from './ContactPreferences';
import {api} from '../api/client';
afterEach(()=>{cleanup();vi.restoreAllMocks();});
test('confirmed ownership links include evidence while stop and restoration messages remain visible',async()=>{
  const save=vi.spyOn(api,'confirmContactIdentity').mockResolvedValue({ok:true});
  const load=vi.fn();
  render(<ContactPreferences channels={[{id:'a',channel_name:'First'},{id:'b',channel_name:'Second'}]} load={load}
    data={{links:[],stops:[{id:'s',channel_id:'a',email:'a@example.test',scope:'creator',body:'Stop contacting me'}],
      consents:[{stop_id:'s',channel_id:'a',email:'a@example.test',reply_id:'r',body:'You may contact me again'}]}}/>);
  fireEvent.change(screen.getByLabelText('原频道'),{target:{value:'a'}});
  fireEvent.change(screen.getByLabelText('关联频道'),{target:{value:'b'}});
  fireEvent.change(screen.getByLabelText('核实依据'),{target:{value:'Owner confirmation in reply #1'}});
  fireEvent.click(screen.getByLabelText('已核实频道归属或代理关系'));
  fireEvent.click(screen.getByText('保存关联依据'));
  await waitFor(()=>expect(save).toHaveBeenCalledWith({a:'a',b:'b',kind:'public_link',
    evidence:'Owner confirmation in reply #1',confirmed:true}));
  expect(screen.getByText('Stop contacting me')).toBeInTheDocument();
  expect(screen.getByText('You may contact me again')).toBeInTheDocument();
});
