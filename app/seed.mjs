// 虚构车次播种：与 fixtures/records.json 同一组合成资料（北京-乌兰巴托-伊尔库茨克，
// 两位旅客复用座位 C1-12），另加一名值班调度与第二批冷藏批次，供边界核对。
export async function seedDemo(base, headers) {
  const post = async (path, body, extra = {}) => {
    const res = await fetch(base + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers, ...extra.headers },
      body: JSON.stringify(body)
    });
    const json = await res.json();
    if (!res.ok) throw new Error(`播种失败 POST ${path}: ${res.status} ${JSON.stringify(json)}`);
    return json;
  };

  const dispatcher = { 'X-Actor-Id': 'dispatcher-1', 'X-Actor-Role': 'dispatcher' };
  const supplier = { 'X-Actor-Id': 'supplier', 'X-Actor-Role': 'supplier' };
  const inspector = { 'X-Actor-Id': 'food-check', 'X-Actor-Role': 'inspector' };

  for (const stop of [
    { id: 'BJ', name: '北京', timezone: 'Asia/Shanghai', depart: '2026-12-01T07:27:00+08:00' },
    { id: 'UB', name: '乌兰巴托', timezone: 'Asia/Ulaanbaatar', depart: '2026-12-02T08:00:00+08:00', border: true },
    { id: 'IRK', name: '伊尔库茨克', timezone: 'Asia/Irkutsk', depart: null }
  ]) await post('/api/stops', stop, { headers: dispatcher });

  await post('/api/runs', {
    id: 'RUN-1', stopIds: ['BJ', 'UB', 'IRK'], borderAfter: 'UB'
  }, { headers: dispatcher });

  await post('/api/crews', { id: 'CREW-A', name: '甲班', segmentIds: ['BJ-UB'] }, { headers: dispatcher });
  await post('/api/crews', { id: 'CREW-B', name: '乙班', segmentIds: ['UB-IRK'] }, { headers: dispatcher });
  await post('/api/actors', { id: 'crew-a', name: '甲班列车员', role: 'crew', crewId: 'CREW-A' }, { headers: dispatcher });
  await post('/api/actors', { id: 'crew-b', name: '乙班列车员', role: 'crew', crewId: 'CREW-B' }, { headers: dispatcher });
  await post('/api/actors', { id: 'food-check', name: '食品检查确认人', role: 'inspector' }, { headers: dispatcher });
  await post('/api/actors', { id: 'supplier', name: '地面供应点', role: 'supplier' }, { headers: dispatcher });

  await post('/api/travelers', {
    id: 'TR-1', name: '虚构旅客甲', seat: 'C1-12', fromStop: 'BJ', toStop: 'UB'
  }, { headers: dispatcher });
  await post('/api/travelers', {
    id: 'TR-2', name: '虚构旅客乙', seat: 'C1-12', fromStop: 'UB', toStop: 'IRK', avoidAllergens: ['soy']
  }, { headers: dispatcher });

  await post('/api/lots', {
    id: 'FD-1', kind: 'rice', quantity: 20, allergens: ['soy'], chilled: true,
    allowedSegments: ['BJ-UB'], expiresAt: '2026-12-02T00:00:00Z'
  }, { headers: supplier });
  await post('/api/lots', {
    id: 'FD-2', kind: 'rice', quantity: 12, allergens: [], chilled: true,
    allowedSegments: ['UB-IRK'], expiresAt: '2026-12-03T00:00:00Z'
  }, { headers: supplier });

  // 补给：先站点交出，再乘务验收（少交/未验收不可卖的核对在 verify 脚本里做）。
  await post('/api/supplies', {
    id: 'SUPPLY-1', stopId: 'BJ', lotId: 'FD-1', quantity: 20
  }, { headers: supplier });
  await post('/api/supplies/SUPPLY-1/accept', {
    acceptedQuantity: 20
  }, { headers: { 'X-Actor-Id': 'crew-a', 'X-Actor-Role': 'crew', 'X-Crew-Id': 'CREW-A' } });

  await post('/api/supplies', {
    id: 'SUPPLY-2', stopId: 'UB', lotId: 'FD-2', quantity: 12
  }, { headers: supplier });

  return { post, dispatcher, supplier, inspector };
}
