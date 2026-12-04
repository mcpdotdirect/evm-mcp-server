import type { McpServer } from "@modelcontextprotocol/server";
import { withRedaction } from "./redaction.js";
import { z } from "zod";

/**
 * Register task-oriented prompts with the MCP server
 *
 * All prompts follow a consistent structure:
 * - Clear objective statement
 * - Step-by-step instructions
 * - Expected outputs
 *
 * Prompts guide the model through complex workflows that would otherwise
 * require multiple tool calls in the correct sequence.
 *
 * @param server The MCP server instance
 */
export function registerEVMPrompts(mcpServer: McpServer) {
  const server = withRedaction(mcpServer);
  server.registerPrompt(
    "diagnose_transaction",
    {
      description: "Analyze transaction status, failures, and provide debugging insights",
      argsSchema: z.object({
        txHash: z.string().describe("Transaction hash to diagnose (0x...)"),
        network: z.string().optional().describe("Network name (default: ethereum)")
      })
    },
    ({ txHash, network = "ethereum" }) => ({
      messages: [{
        role: "user",
        content: {
          type: "text",
          text: `# Transaction Diagnosis

**Objective**: Analyze transaction ${txHash} on ${network} and identify any issues

## Investigation Process

### 1. Gather Transaction Data
- Call \`get_transaction\` to fetch transaction details
- Call \`get_transaction_receipt\` to get status and gas used
- Note: both calls are read-only and free

### 2. Status Assessment
Determine transaction state:
- **Pending**: Not yet mined (check mempool conditions)
- **Confirmed**: Successfully executed (status='success')
- **Failed**: Execution failed (status='failed')
- **Replaced**: Transaction was dropped/replaced (check nonce)

### 3. Failure Analysis
If transaction failed, investigate:

**Out of Gas**:
- Compare gasUsed vs gasLimit in receipt
- If gasUsed >= gasLimit, suggest increasing gas limit

**Contract Revert**:
- Check function called and parameters
- Verify sufficient balance/approvals
- Look for require/revert statements in contract

**Invalid Nonce**:
- Compare transaction nonce with account's current nonce
- Suggest pending transactions may need replacement

**Other Issues**:
- Check sender/recipient addresses are valid
- Verify function parameters are correct type
- Look for access control restrictions

### 4. Gas Analysis
- Calculate gas cost: gasUsed * gasPrice
- Compare to current gas prices (call \`chains\` with the chain)
- Assess if overpaid or underpaid

## Output Format

Provide structured diagnosis:
- **Status**: Pending/Confirmed/Failed with reason
- **Transaction Hash**: The hash analyzed
- **From/To**: Addresses involved
- **Function**: What was called
- **Gas Analysis**: Used vs limit, cost
- **Issue (if failed)**: Root cause and explanation
- **Recommended Actions**: Next steps to resolve

## Important Notes
- Be specific about error messages and codes
- Provide actionable recommendations
- Link issues to specific contract behavior
- Suggest solutions (retry, increase gas, fix parameters, etc.)
`
        }
      }]
    })
  );

  // ============================================================================
  // WALLET ANALYSIS PROMPTS
  // ============================================================================

  server.registerPrompt(
    "analyze_wallet",
    {
      description: "Get comprehensive overview of wallet assets, balances, and activity",
      argsSchema: z.object({
        address: z.string().describe("Wallet address or ENS name to analyze"),
        network: z.string().optional().describe("Network name (default: ethereum)"),
        tokens: z.string().optional().describe("Comma-separated token addresses to check")
      })
    },
    ({ address, network = "ethereum", tokens }) => {
      const tokenList = tokens ? tokens.split(',').map(t => t.trim()) : [];
      return {
        messages: [{
          role: "user",
          content: {
            type: "text",
            text: `# Wallet Analysis

**Objective**: Provide complete asset overview for ${address} on ${network}

## Information Gathering

### 1. Address Resolution
- If input contains '.eth', call \`resolve_ens_name\` to get address
- Otherwise use as direct address
- Provide both resolved address and ENS name if applicable

### 2. Native Token Balance
- Call \`get_balance\` to fetch native token (ETH/MATIC/etc) balance
- Report both wei and ether/human-readable formats
- Note: Free read-only call

### 3. Token Balances
${tokenList.length > 0
                ? `- Call \`get_token_balance\` for each token:\n${tokenList.map(t => `  * ${t}`).join('\n')}`
                : `- If specific tokens provided: call \`get_token_balance\` for each
- Include token symbol and decimals if available`}

## Output Format

Provide analysis with clear sections:

**Wallet Overview**
- Address: [address]
- ENS Name: [name or none]
- Network: [network]

**Native Token Balance**
- Ether: [formatted amount]
- Wei: [raw amount]
- In USD (if price available): [estimated value]

**Token Holdings** (if requested)
- Token: [address]
- Symbol: [symbol]
- Balance: [formatted]
- Decimals: [decimals]

**Summary**
- Total assets value (if prices available)
- Primary holdings
- Notable observations

## Key Considerations
- Show both formatted and raw amounts
- Include token decimals for precision
- Note if wallet has low/no balance
- Highlight any unusual patterns
- Be clear about what data was available vs not
`
          }
        }]
      };
    }
  );


  // ============================================================================
  // SMART CONTRACT ANALYSIS PROMPTS
  // ============================================================================


  server.registerPrompt(
    "explore_contract",
    {
      description: "Analyze contract functions and state without requiring full ABI",
      argsSchema: z.object({
        contractAddress: z.string().describe("Contract address to explore"),
        network: z.string().optional().describe("Network name (default: ethereum)"),
        fetchAbi: z.string().optional().describe("Set to 'true' to auto-fetch ABI (requires ETHERSCAN_API_KEY)")
      })
    },
    ({ contractAddress, network = "ethereum", fetchAbi }) => ({
      messages: [{
        role: "user",
        content: {
          type: "text",
          text: `# Contract Exploration

**Objective**: Understand what contract ${contractAddress} does and how to use it

## Exploration Strategy

${fetchAbi === 'true'
              ? `### With Full ABI (Fetched)
1. Call \`source\` for the verified source and ABI
2. Parse all available functions
3. Call \`read_contract\` for important state functions
4. Build comprehensive understanding
`
              : `### Without Full ABI (Probing)
1. Test common function signatures
2. Call \`read_contract\` with standard functions:
   - name(), symbol(), decimals(), totalSupply()
   - owner(), paused(), version()
   - balanceOf(), allowance(), totalSupply()
3. Infer contract type from successful calls
`}

## Detection Process

### 1. Identify Contract Type
Based on available functions, determine:
- **Token**: Has name, symbol, decimals, totalSupply, balanceOf
- **NFT/ERC721**: Has tokenURI, ownerOf, name, symbol
- **NFT/ERC1155**: Has uri, balanceOf, balanceOfBatch
- **Staking**: Has stake, unstake, reward, claim functions
- **DEX**: Has swap, liquidity, pair functions
- **Other**: Analyze unique functions

### 2. Gather Key Information

For each contract type:

**Token (ERC20)**:
- name, symbol, decimals, totalSupply
- If owner, supply cap, minting rules
- If tax/fee mechanism

**NFT (ERC721)**:
- name, symbol, totalSupply
- baseURI, tokenURI patterns
- royalty info if available

**Staking/Farming**:
- Pool info, APY, reward token
- Lockup periods, early withdrawal penalties
- Reward distribution mechanism

### 3. Security Assessment
- Check for pause functions (risk of rug)
- Look for upgrade mechanisms (upgradeable proxy)
- Identify admin-only functions
- Note unusual patterns

## Output Format

**Contract Overview**
- Address: [address]
- Type: [identified type]
- Network: [network]
- Verified: [yes/if ABI was fetched]

**Key Properties**
[Type-specific details discovered]

**Available Functions**
- Read-only: [list]
- State-changing: [list]
- Admin: [list if any]

**How to Use**
[Step-by-step guide for primary use case]

**Security Notes**
[Observations and recommendations]

**Limitations**
[What couldn't be determined without full ABI]

## When to Use ABI Fetch
- Need complete function list
- Want detailed parameter information
- Exploring unfamiliar/complex contracts
- Security due diligence
- Learn contract architecture
`
        }
      }]
    })
  );

  // ============================================================================
  // NETWORK & EDUCATION PROMPTS
  // ============================================================================




}
