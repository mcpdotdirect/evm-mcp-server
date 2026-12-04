import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import * as services from "../core/services/index.js";
import { type Address, type Hash } from 'viem';
import { normalize } from 'viem/ens';
import { withRedaction } from "./redaction.js";
import { registerCoreTool } from "./register.js";
import { chainsTool } from "../core/tools/chains.js";

/**
 * Registers every tool. Tools moved to the 3.0 contract live in src/core/tools and are
 * registered through registerCoreTool; the rest are v2 tools awaiting their 3.0 replacement.
 *
 * No tool signs or sends. A configured EVM_PRIVATE_KEY or EVM_MNEMONIC is only read for its
 * address, by get_allowance when no owner is given. Keys are never tool arguments. Tools that
 * accept addresses also take ENS names, resolved on Ethereum mainnet.
 */
export function registerEVMTools(mcpServer: McpServer) {
  const server = withRedaction(mcpServer);
  const { getConfiguredWallet } = services;

  registerCoreTool(server, chainsTool);

  // ============================================================================
  // ENS TOOLS (Read-only)
  // ============================================================================

  server.registerTool(
    "resolve_ens_name",
    {
      description: "Resolve an ENS name to an Ethereum address",
      inputSchema: z.object({
        ensName: z.string().describe("ENS name to resolve (e.g., 'vitalik.eth')"),
        network: z.string().optional().describe("Network name or chain ID. ENS resolution works best on Ethereum mainnet. Defaults to Ethereum mainnet.")
      }),
      annotations: {
        title: "Resolve ENS Name",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true
      }
    },
    async ({ ensName, network = "ethereum" }) => {
      try {
        if (!ensName.includes('.')) {
          return {
            content: [{ type: "text", text: `Error: "${ensName}" is not a valid ENS name. ENS names must contain a dot (e.g., 'name.eth').` }],
            isError: true
          };
        }
        const normalizedEns = normalize(ensName);
        const address = await services.resolveAddress(ensName, network);

        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              ensName,
              normalizedName: normalizedEns,
              resolvedAddress: address,
              network
            }, null, 2)
          }]
        };
      } catch (error) {
        return {
          content: [{ type: "text", text: `Error resolving ENS name: ${error instanceof Error ? error.message : String(error)}` }],
          isError: true
        };
      }
    }
  );

  server.registerTool(
    "lookup_ens_address",
    {
      description: "Lookup the ENS name for an Ethereum address (reverse resolution)",
      inputSchema: z.object({
        address: z.string().describe("Ethereum address to lookup"),
        network: z.string().optional().describe("Network name or chain ID. Defaults to Ethereum mainnet.")
      }),
      annotations: {
        title: "Lookup ENS Address",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true
      }
    },
    async ({ address, network = "ethereum" }) => {
      try {
        const client = await services.getPublicClient(network);
        const ensName = await client.getEnsName({
          address: address as Address
        });
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              address,
              ensName: ensName || "No ENS name found",
              network
            }, null, 2)
          }]
        };
      } catch (error) {
        return {
          content: [{ type: "text", text: `Error looking up ENS name: ${error instanceof Error ? error.message : String(error)}` }],
          isError: true
        };
      }
    }
  );

  // ============================================================================
  // BALANCE TOOLS (Read-only)
  // ============================================================================

  server.registerTool(
    "get_balance",
    {
      description: "Get the native token balance (ETH, MATIC, etc.) for an address",
      inputSchema: z.object({
        address: z.string().describe("The wallet address or ENS name"),
        network: z.string().optional().describe("Network name or chain ID. Defaults to Ethereum mainnet.")
      }),
      annotations: {
        title: "Get Native Token Balance",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true
      }
    },
    async ({ address, network = "ethereum" }) => {
      try {
        const balance = await services.getETHBalance(address as Address, network);
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              network,
              address,
              balance: { wei: balance.wei.toString(), ether: balance.ether }
            }, null, 2)
          }]
        };
      } catch (error) {
        return {
          content: [{ type: "text", text: `Error fetching balance: ${error instanceof Error ? error.message : String(error)}` }],
          isError: true
        };
      }
    }
  );

  server.registerTool(
    "get_token_balance",
    {
      description: "Get the ERC20 token balance for an address",
      inputSchema: z.object({
        address: z.string().describe("The wallet address or ENS name"),
        tokenAddress: z.string().describe("The ERC20 token contract address"),
        network: z.string().optional().describe("Network name or chain ID. Defaults to Ethereum mainnet.")
      }),
      annotations: {
        title: "Get ERC20 Token Balance",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true
      }
    },
    async ({ address, tokenAddress, network = "ethereum" }) => {
      try {
        const balance = await services.getERC20Balance(tokenAddress as Address, address as Address, network);
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              network,
              tokenAddress,
              address,
              balance: {
                raw: balance.raw.toString(),
                formatted: balance.formatted,
                symbol: balance.token.symbol,
                decimals: balance.token.decimals
              }
            }, null, 2)
          }]
        };
      } catch (error) {
        return {
          content: [{ type: "text", text: `Error fetching token balance: ${error instanceof Error ? error.message : String(error)}` }],
          isError: true
        };
      }
    }
  );

  server.registerTool(
    "get_allowance",
    {
      description: "Check the allowance granted to a spender for a token. This tells you how much of a token an address can spend on your behalf.",
      inputSchema: z.object({
        tokenAddress: z.string().describe("The ERC20 token contract address"),
        spenderAddress: z.string().describe("The address allowed to spend the token (usually a contract address)"),
        ownerAddress: z.string().optional().describe("The owner address. Defaults to the configured wallet's address, which is derived from EVM_PRIVATE_KEY or EVM_MNEMONIC; this only reads the address and works with signing disabled."),
        network: z.string().optional().describe("Network name or chain ID. Defaults to Ethereum mainnet.")
      }),
      annotations: {
        title: "Get Token Allowance",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true
      }
    },
    async ({ tokenAddress, spenderAddress, ownerAddress, network = "ethereum" }) => {
      try {
        const owner = ownerAddress ? (ownerAddress as Address) : getConfiguredWallet().address;
        const client = await services.getPublicClient(network);

        const allowance = await client.readContract({
          address: tokenAddress as Address,
          abi: [
            {
              name: 'allowance',
              type: 'function',
              inputs: [
                { name: 'owner', type: 'address' },
                { name: 'spender', type: 'address' }
              ],
              outputs: [{ name: '', type: 'uint256' }],
              stateMutability: 'view'
            }
          ],
          functionName: 'allowance',
          args: [owner, spenderAddress as Address]
        });

        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              network,
              tokenAddress,
              owner,
              spenderAddress,
              allowance: allowance.toString(),
              message: allowance === 0n ? "No allowance set" : "Allowance is set"
            }, null, 2)
          }]
        };
      } catch (error) {
        return {
          content: [{ type: "text", text: `Error fetching allowance: ${error instanceof Error ? error.message : String(error)}` }],
          isError: true
        };
      }
    }
  );

  // ============================================================================
  // TRANSACTION TOOLS (Read-only)
  // ============================================================================

  server.registerTool(
    "get_transaction",
    {
      description: "Get transaction details by transaction hash",
      inputSchema: z.object({
        txHash: z.string().describe("Transaction hash (0x...)"),
        network: z.string().optional().describe("Network name or chain ID. Defaults to Ethereum mainnet.")
      }),
      annotations: {
        title: "Get Transaction",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true
      }
    },
    async ({ txHash, network = "ethereum" }) => {
      try {
        const tx = await services.getTransaction(txHash as Hash, network);
        return { content: [{ type: "text", text: services.helpers.formatJson(tx) }] };
      } catch (error) {
        return {
          content: [{ type: "text", text: `Error fetching transaction: ${error instanceof Error ? error.message : String(error)}` }],
          isError: true
        };
      }
    }
  );

  server.registerTool(
    "get_transaction_receipt",
    {
      description: "Get transaction receipt (confirmation status, gas used, logs). Use this to check if a transaction has been confirmed.",
      inputSchema: z.object({
        txHash: z.string().describe("Transaction hash (0x...)"),
        network: z.string().optional().describe("Network name or chain ID. Defaults to Ethereum mainnet.")
      }),
      annotations: {
        title: "Get Transaction Receipt",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true
      }
    },
    async ({ txHash, network = "ethereum" }) => {
      try {
        const client = await services.getPublicClient(network);
        const receipt = await client.getTransactionReceipt({
          hash: txHash as Hash
        });
        return { content: [{ type: "text", text: services.helpers.formatJson(receipt) }] };
      } catch (error) {
        return {
          content: [{ type: "text", text: `Error fetching transaction receipt: ${error instanceof Error ? error.message : String(error)}` }],
          isError: true
        };
      }
    }
  );

  server.registerTool(
    "wait_for_transaction",
    {
      description: "Wait for a transaction to be confirmed (mined). Polls the network until confirmation.",
      inputSchema: z.object({
        txHash: z.string().describe("Transaction hash (0x...)"),
        confirmations: z.number().optional().describe("Number of block confirmations required. Defaults to 1."),
        network: z.string().optional().describe("Network name or chain ID. Defaults to Ethereum mainnet.")
      }),
      annotations: {
        title: "Wait For Transaction",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true
      }
    },
    async ({ txHash, confirmations = 1, network = "ethereum" }) => {
      try {
        const client = await services.getPublicClient(network);
        const receipt = await client.waitForTransactionReceipt({
          hash: txHash as Hash,
          confirmations
        });

        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              network,
              txHash,
              status: receipt.status === 'success' ? 'confirmed' : 'failed',
              blockNumber: receipt.blockNumber.toString(),
              gasUsed: receipt.gasUsed.toString(),
              confirmations
            }, null, 2)
          }]
        };
      } catch (error) {
        return {
          content: [{ type: "text", text: `Error waiting for transaction: ${error instanceof Error ? error.message : String(error)}` }],
          isError: true
        };
      }
    }
  );

  // ============================================================================
  // SMART CONTRACT TOOLS
  // ============================================================================

  server.registerTool(
    "get_contract_abi",
    {
      description: "Fetch a contract's full ABI from Etherscan/block explorers. Use this to understand verified contracts before interacting. Requires ETHERSCAN_API_KEY. Supports 30+ EVM networks. Works best with verified contracts on block explorers.",
      inputSchema: z.object({
        contractAddress: z.string().describe("The contract address (0x...)"),
        network: z.string().optional().describe("Network name or chain ID. Defaults to ethereum. Supported: ethereum, polygon, arbitrum, optimism, base, avalanche, gnosis, fantom, bsc, celo, scroll, linea, zksync, manta, blast, and testnets (sepolia, mumbai, arbitrum-sepolia, optimism-sepolia, base-sepolia, avalanche-fuji)")
      }),
      annotations: {
        title: "Get Contract ABI",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true
      }
    },
    async ({ contractAddress, network = "ethereum" }) => {
      try {
        const abi = await services.fetchContractABI(contractAddress as Address, network);
        const parsed = services.parseABI(abi);
        const readableFunctions = services.getReadableFunctions(parsed);

        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              contractAddress,
              network,
              abiFormat: "json",
              readableFunctions,
              totalFunctions: parsed.filter(i => i.type === 'function').length,
              abi: parsed
            }, null, 2)
          }]
        };
      } catch (error) {
        return {
          content: [{ type: "text", text: `Error fetching ABI: ${error instanceof Error ? error.message : String(error)}` }],
          isError: true
        };
      }
    }
  );

  server.registerTool(
    "read_contract",
    {
      description: "Call read-only functions on a smart contract. Automatically fetches ABI from block explorer if not provided (requires ETHERSCAN_API_KEY). Falls back to common functions if contract is not verified. Use this to query contract state and data.",
      inputSchema: z.object({
        contractAddress: z.string().describe("The contract address"),
        functionName: z.string().describe("Function name (e.g., 'name', 'symbol', 'balanceOf', 'totalSupply', 'owner')"),
        args: z.array(z.string()).optional().describe("Function arguments as strings (e.g., ['0xAddress'] for balanceOf)"),
        abiJson: z.string().optional().describe("Full contract ABI as JSON string (optional - will auto-fetch verified contract ABI if not provided)"),
        network: z.string().optional().describe("Network name or chain ID. Defaults to Ethereum mainnet.")
      }),
      annotations: {
        title: "Read Smart Contract",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true
      }
    },
    async ({ contractAddress, functionName, args = [], abiJson, network = "ethereum" }) => {
      try {
        const client = await services.getPublicClient(network);

        let abi: any[] | undefined;
        let functionAbi: any;

        // If ABI is provided, use it
        if (abiJson) {
          try {
            abi = services.parseABI(abiJson);
            functionAbi = services.getFunctionFromABI(abi, functionName);
          } catch (error) {
            return {
              content: [{
                type: "text",
                text: `Error parsing provided ABI: ${error instanceof Error ? error.message : String(error)}`
              }],
              isError: true
            };
          }
        } else {
          // Try to auto-fetch ABI from block explorer
          try {
            const fetchedAbi = await services.fetchContractABI(contractAddress as Address, network);
            abi = services.parseABI(fetchedAbi);
            functionAbi = services.getFunctionFromABI(abi, functionName);
          } catch (fetchError) {
            // Fall back to common function signatures
            const commonFunctions: { [key: string]: any } = {
              'name': { inputs: [], outputs: [{ type: 'string' }] },
              'symbol': { inputs: [], outputs: [{ type: 'string' }] },
              'decimals': { inputs: [], outputs: [{ type: 'uint8' }] },
              'totalSupply': { inputs: [], outputs: [{ type: 'uint256' }] },
              'balanceOf': { inputs: [{ type: 'address' }], outputs: [{ type: 'uint256' }] },
              'allowance': { inputs: [{ type: 'address' }, { type: 'address' }], outputs: [{ type: 'uint256' }] },
            };

            if (!commonFunctions[functionName]) {
              return {
                content: [{
                  type: "text",
                  text: `Error: Could not auto-fetch ABI (${fetchError instanceof Error ? fetchError.message : String(fetchError)}). Function '${functionName}' not in common signatures. Use get_contract_abi to fetch and provide the full ABI, or provide abiJson parameter.`
                }],
                isError: true
              };
            }

            functionAbi = {
              name: functionName,
              type: 'function',
              inputs: commonFunctions[functionName].inputs,
              outputs: commonFunctions[functionName].outputs,
              stateMutability: 'view'
            };
          }
        }

        const result = await client.readContract({
          address: contractAddress as Address,
          abi: [functionAbi],
          functionName: functionName,
          args: args as any
        });

        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              contractAddress,
              function: functionName,
              args: args.length > 0 ? args : undefined,
              result: result?.toString(),
              abiSource: abiJson ? 'provided' : 'auto-fetched or built-in'
            }, null, 2)
          }]
        };
      } catch (error) {
        return {
          content: [{ type: "text", text: `Error reading contract: ${error instanceof Error ? error.message : String(error)}` }],
          isError: true
        };
      }
    }
  );

  server.registerTool(
    "multicall",
    {
      description: "Batch multiple contract read calls into a single RPC request. Significantly reduces latency and RPC usage when querying multiple functions. Uses the Multicall3 contract deployed on all major networks. Perfect for portfolio analysis, price aggregation, and querying multiple contract states efficiently.",
      inputSchema: z.object({
        calls: z.array(z.object({
          contractAddress: z.string().describe("The contract address"),
          functionName: z.string().describe("Function name to call"),
          args: z.array(z.string()).optional().describe("Function arguments as strings"),
          abiJson: z.string().optional().describe("Contract ABI as JSON string (optional - will auto-fetch if not provided)")
        })).describe("Array of contract calls to batch together"),
        allowFailure: z.boolean().optional().describe("If true, returns partial results even if some calls fail. Defaults to true."),
        network: z.string().optional().describe("Network name or chain ID. Defaults to Ethereum mainnet.")
      }),
      annotations: {
        title: "Multicall (Batch Read)",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true
      }
    },
    async ({ calls, allowFailure = true, network = "ethereum" }) => {
      try {
        // Build contracts array with ABIs
        const contractsWithAbis = await Promise.all(
          calls.map(async (call) => {
            let abi: any[];
            let functionAbi: any;

            // If ABI is provided, use it
            if (call.abiJson) {
              try {
                abi = services.parseABI(call.abiJson);
                functionAbi = services.getFunctionFromABI(abi, call.functionName);
              } catch (error) {
                throw new Error(`Error parsing ABI for ${call.contractAddress}: ${error instanceof Error ? error.message : String(error)}`);
              }
            } else {
              // Try to auto-fetch ABI
              try {
                const fetchedAbi = await services.fetchContractABI(call.contractAddress as Address, network);
                abi = services.parseABI(fetchedAbi);
                functionAbi = services.getFunctionFromABI(abi, call.functionName);
              } catch (fetchError) {
                // Fall back to common function signatures
                const commonFunctions: { [key: string]: any } = {
                  'name': { inputs: [], outputs: [{ type: 'string' }], stateMutability: 'view' },
                  'symbol': { inputs: [], outputs: [{ type: 'string' }], stateMutability: 'view' },
                  'decimals': { inputs: [], outputs: [{ type: 'uint8' }], stateMutability: 'view' },
                  'totalSupply': { inputs: [], outputs: [{ type: 'uint256' }], stateMutability: 'view' },
                  'balanceOf': { inputs: [{ type: 'address' }], outputs: [{ type: 'uint256' }], stateMutability: 'view' },
                  'allowance': { inputs: [{ type: 'address' }, { type: 'address' }], outputs: [{ type: 'uint256' }], stateMutability: 'view' },
                };

                if (!commonFunctions[call.functionName]) {
                  throw new Error(`Could not auto-fetch ABI for ${call.contractAddress}. Function '${call.functionName}' not in common signatures. Please provide abiJson parameter.`);
                }

                functionAbi = {
                  name: call.functionName,
                  type: 'function',
                  inputs: commonFunctions[call.functionName].inputs,
                  outputs: commonFunctions[call.functionName].outputs,
                  stateMutability: 'view'
                };
              }
            }

            return {
              address: call.contractAddress as Address,
              abi: [functionAbi],
              functionName: call.functionName,
              args: call.args || []
            };
          })
        );

        // Execute multicall
        const results = await services.multicall(contractsWithAbis, allowFailure, network);

        // Format results
        const formattedResults = results.map((result: any, index: number) => {
          const call = calls[index];
          if (result.status === 'success') {
            return {
              contractAddress: call.contractAddress,
              functionName: call.functionName,
              args: call.args,
              result: result.result?.toString(),
              status: 'success'
            };
          } else {
            return {
              contractAddress: call.contractAddress,
              functionName: call.functionName,
              args: call.args,
              error: result.error?.message || 'Unknown error',
              status: 'failure'
            };
          }
        });

        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              network,
              totalCalls: calls.length,
              successfulCalls: formattedResults.filter((r: any) => r.status === 'success').length,
              failedCalls: formattedResults.filter((r: any) => r.status === 'failure').length,
              results: formattedResults
            }, null, 2)
          }]
        };
      } catch (error) {
        return {
          content: [{ type: "text", text: `Error executing multicall: ${error instanceof Error ? error.message : String(error)}` }],
          isError: true
        };
      }
    }
  );

  // ============================================================================
  // NFT TOOLS (Read-only)
  // ============================================================================

  server.registerTool(
    "get_nft_info",
    {
      description: "Get information about an ERC721 NFT including metadata URI",
      inputSchema: z.object({
        contractAddress: z.string().describe("The NFT contract address"),
        tokenId: z.string().describe("The NFT token ID"),
        network: z.string().optional().describe("Network name or chain ID. Defaults to Ethereum mainnet.")
      }),
      annotations: {
        title: "Get NFT Info",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true
      }
    },
    async ({ contractAddress, tokenId, network = "ethereum" }) => {
      try {
        const nftInfo = await services.getERC721TokenMetadata(contractAddress as Address, BigInt(tokenId), network);
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              network,
              contract: contractAddress,
              tokenId,
              ...nftInfo
            }, null, 2)
          }]
        };
      } catch (error) {
        return {
          content: [{ type: "text", text: `Error fetching NFT info: ${error instanceof Error ? error.message : String(error)}` }],
          isError: true
        };
      }
    }
  );

  server.registerTool(
    "get_erc1155_balance",
    {
      description: "Get ERC1155 token balance for an address",
      inputSchema: z.object({
        contractAddress: z.string().describe("The ERC1155 contract address"),
        tokenId: z.string().describe("The token ID"),
        address: z.string().describe("The owner address or ENS name"),
        network: z.string().optional().describe("Network name or chain ID. Defaults to Ethereum mainnet.")
      }),
      annotations: {
        title: "Get ERC1155 Balance",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true
      }
    },
    async ({ contractAddress, tokenId, address, network = "ethereum" }) => {
      try {
        const balance = await services.getERC1155Balance(contractAddress as Address, address as Address, BigInt(tokenId), network);
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              network,
              contract: contractAddress,
              tokenId,
              owner: address,
              balance: balance.toString()
            }, null, 2)
          }]
        };
      } catch (error) {
        return {
          content: [{ type: "text", text: `Error fetching ERC1155 balance: ${error instanceof Error ? error.message : String(error)}` }],
          isError: true
        };
      }
    }
  );
}
