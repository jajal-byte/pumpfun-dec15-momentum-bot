[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/jajal-byte/pumpfun-dec15-momentum-bot/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/jajal-byte/pumpfun-dec15-momentum-bot/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

# Tuned momentum pump.fun bot

A deterministic paper-trading strategy that tracks each mint's bonding-curve price by slot and buys a 0.05 SOL position when the 20-slot return is between 8% and 25%, provided the curve has at least 5 SOL of real reserves. It holds at most five positions, attempts each mint only once, and exits at a conservatively estimated 25% profit, 12% loss, or after 600 slots. It prioritizes exits and uses only observed curve reserves and harness fee estimates.
