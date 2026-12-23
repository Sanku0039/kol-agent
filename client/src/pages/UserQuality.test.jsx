import React from 'react';
import {afterEach,expect,test,vi} from 'vitest';
import {cleanup,fireEvent,render,screen} from '@testing-library/react';
import {QualityObservation,QualityControls} from './UserQuality';
afterEach(cleanup);
const t=(zh,en)=>en;

test('quality entry preserves the eligible seven-day denominator separately from activations',()=>{
  const act=vi.fn();
  render(<QualityObservation p={{id:'placement',goal:'growth',users:100}} act={act} t={t}/>);
  fireEvent.click(screen.getByText('Acquired user quality'));
  fireEvent.change(screen.getByLabelText('Observation date UTC'),{target:{value:'2020-02-01'}});
  fireEvent.change(screen.getByLabelText('Users eligible for 7-day observation'),{target:{value:'20'}});
  fireEvent.change(screen.getByLabelText('Eligible users active on day 7'),{target:{value:'10'}});
  fireEvent.change(screen.getByLabelText('Users completing at least two tasks within the collaboration period'),{target:{value:'15'}});
  fireEvent.click(screen.getByText('Save quality observation'));
  expect(act).toHaveBeenCalledWith({action:'user_quality',items:[{placement_id:'placement',as_of:'2020-02-01',
    activated:100,eligible7:20,retained7:10,repeat_users:15,source:'manual'}]});
});

test('product stage and peer minimum are saved as explicit quality rules',()=>{
  const act=vi.fn();
  render(<QualityControls data={{user_quality:{rule:{stage:'auto',minimum:20},product:{comparisons:[]}}}} act={act} t={t}/>);
  fireEvent.change(screen.getByLabelText('Product stage'),{target:{value:'growth'}});
  fireEvent.change(screen.getByLabelText('Minimum comparable creators'),{target:{value:'30'}});
  fireEvent.click(screen.getByText('Save user quality rules'));
  expect(act).toHaveBeenCalledWith({action:'quality_rules',stage:'growth',minimum:30});
});
