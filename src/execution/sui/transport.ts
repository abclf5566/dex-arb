export interface SuiExecutionTransport {
  getCoinBalance(address:string, coinType:string): Promise<bigint>;
  executeSignedTransaction(txBytesBase64:string, signature:string): Promise<{
    txHash:string; status:"confirmed"|"failed"; gasPaidSui?:number;
  }>;
}

export function createSuiGraphqlTransport(endpoint = "https://graphql.mainnet.sui.io/graphql"): SuiExecutionTransport {
  async function call<T>(query:string, variables:Record<string,unknown>): Promise<T> {
    const response = await fetch(endpoint, {method:"POST", headers:{"Content-Type":"application/json"},
      body:JSON.stringify({query, variables})});
    if (!response.ok) throw new Error("graphql_http_error");
    const {data, errors} = await response.json() as {data:T; errors?:unknown[]};
    if (!data || errors?.length) throw new Error("graphql_error");
    return data;
  }
  return {
    async getCoinBalance(address, coinType) {
      const read = (arg:string) => call<{address:{balance:{totalBalance:string}}}>(
        `query($a:SuiAddress!, $c:String!) { address(address:$a){ balance(${arg}:$c){ totalBalance } } }`,
        {a:address,c:coinType});
      const data = await read("type").catch(() => read("coinType"));
      const value = data.address.balance.totalBalance;
      if (!/^\d+$/.test(value)) throw new Error("invalid_balance");
      return BigInt(value);
    },
    async executeSignedTransaction(bytes, signature) {
      const data = await call<{executeTransaction:{effects:{status:string; transaction:{digest:string}}}}>(
        `mutation($b:Base64!, $s:[Base64!]!) {
          executeTransaction(transactionDataBcs:$b, signatures:$s){ effects{ status transaction{ digest } } }
        }`, {b:bytes,s:[signature]});
      const effects = data.executeTransaction.effects;
      if (!effects.transaction.digest || !["SUCCESS","FAILURE"].includes(effects.status)) throw new Error("unknown_outcome");
      return {txHash:effects.transaction.digest,status:effects.status === "SUCCESS" ? "confirmed":"failed"};
    }
  };
}
