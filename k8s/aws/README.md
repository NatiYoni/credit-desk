# AWS overlay

**These files have never run on AWS.** CI renders them and checks them against the Kubernetes schemas. That shows
they are well-formed, not that they work. The values in capitals come from the Terraform outputs in `infra/aws`.

What differs from the local cluster:

|          | Local                                | AWS                                                |
| -------- | ------------------------------------ | -------------------------------------------------- |
| Database | One MySQL pod                        | RDS for MySQL, two availability zones              |
| Sign-in  | A stand-in that signs its own tokens | The company's identity provider                    |
| Way in   | A port on the node                   | An internal load balancer, HTTPS only              |
| Secrets  | Made by `scripts/cluster.sh`         | AWS Secrets Manager, copied in by External Secrets |

The cluster also needs the AWS Load Balancer Controller, External Secrets Operator and metrics-server.
