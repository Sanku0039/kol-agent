const express = require('express');
const {handle} = require('./http');
const {fail} = require('../util');
const blind = require('../blind');
const {MARKETS} = require('../kol-agent');

module.exports = ({db}) => {
  const r=express.Router();
  r.use('/:market',(req,res,next)=>{
    if (req.user.role!=='negotiator') return res.status(403).json({error:'Use the independent negotiator account'});
    if (!MARKETS.includes(req.params.market)) return res.status(400).json({error:'Unknown market'});
    res.set('Cache-Control','no-store');
    next();
  });
  r.get('/:market',handle(req=>({items:blind.desk(db,req.params.market)})));
  r.post('/:market',handle(async req=>{
    if (!req.body) throw fail('BODY','No negotiation details');
    await db.transaction(async tx=>blind.record(tx,req.params.market,req.body,req.user.email));
    return {ok:true};
  }));
  return r;
};
