# Plans everything against a mocked provider. Needs no AWS account and creates nothing.
mock_provider "aws" {
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}" }
  }
}

variables {
  admin_cidrs    = ["203.0.113.0/24"]
  admin_role_arn = "arn:aws:iam::123456789012:role/admin"
}

run "the_database_is_private_encrypted_and_recoverable" {
  command = plan
  assert {
    condition     = !aws_db_instance.main.publicly_accessible && aws_db_instance.main.storage_encrypted
    error_message = "The database must be private and encrypted."
  }
  assert {
    condition     = aws_db_instance.main.multi_az && aws_db_instance.main.backup_retention_period >= 7
    error_message = "The database needs a standby and at least a week of backups."
  }
  assert {
    condition     = aws_db_instance.main.deletion_protection && !aws_db_instance.main.skip_final_snapshot
    error_message = "The database must not be easy to delete."
  }
  assert {
    condition     = one([for p in aws_db_parameter_group.main.parameter : p.value if p.name == "require_secure_transport"]) == "1"
    error_message = "The database must refuse connections without TLS."
  }
}

run "network_policies_are_enforced" {
  command = plan
  assert {
    condition     = jsondecode(aws_eks_addon.network.configuration_values).enableNetworkPolicy == "true"
    error_message = "Without this setting EKS ignores every NetworkPolicy."
  }
}

run "pods_cannot_read_the_nodes_credentials" {
  command = plan
  assert {
    condition = (
      aws_launch_template.nodes.metadata_options[0].http_tokens == "required" &&
      aws_launch_template.nodes.metadata_options[0].http_put_response_hop_limit == 1
    )
    error_message = "Nodes must require metadata tokens and keep them on the node."
  }
}

run "subnets_do_not_overlap" {
  command = plan
  assert {
    condition     = length(distinct(concat(aws_subnet.public[*].cidr_block, aws_subnet.private[*].cidr_block))) == 4
    error_message = "Each subnet needs its own range."
  }
}

run "an_open_kubernetes_api_is_refused" {
  command = plan
  variables {
    admin_cidrs = ["0.0.0.0/0"]
  }
  expect_failures = [var.admin_cidrs]
}

run "one_zone_is_refused" {
  command = plan
  variables {
    zones = ["eu-west-1a"]
  }
  expect_failures = [var.zones]
}
